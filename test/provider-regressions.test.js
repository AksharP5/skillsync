import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkPendingGitHistory, checkVault } from '../src/core/check.js';
import { commitAllIfChanged, git, pullRebase } from '../src/core/git.js';
import { assignPluginProfile, loadLocalPluginState, savePluginProfile, syncPlugins, updatePlugins } from '../src/core/plugins.js';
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

test('sync Git operations leave a user-started rebase and staged resolution intact', async (t) => {
  const vault = await fixture(t);
  const file = path.join(vault, 'notes.txt');
  await git(['init', '-b', 'main'], vault);
  await git(['config', 'user.email', 'test@example.invalid'], vault);
  await git(['config', 'user.name', 'SkillSync Test'], vault);
  await writeFile(file, 'original\n');
  await commitAllIfChanged(vault, 'original');
  await git(['switch', '-c', 'topic'], vault);
  await writeFile(file, 'topic\n');
  await commitAllIfChanged(vault, 'topic edit');
  await git(['switch', 'main'], vault);
  await writeFile(file, 'main\n');
  await commitAllIfChanged(vault, 'main edit');
  await git(['switch', 'topic'], vault);
  await assert.rejects(git(['rebase', 'main'], vault));
  assert.notEqual((await git(['ls-files', '--unmerged'], vault)).stdout, '');
  await writeFile(file, 'resolved\n');
  await git(['add', '--', 'notes.txt'], vault);
  const { stdout: staged } = await git(['diff', '--cached'], vault);

  await assert.rejects(pullRebase(vault), /A Git rebase is already in progress/);
  await assert.rejects(commitAllIfChanged(vault, 'sync'), /A Git rebase is already in progress/);
  await assert.rejects(syncVault({ vaultPath: vault, pull: false }), /A Git rebase is already in progress/);
  assert.equal((await git(['diff', '--cached'], vault)).stdout, staged);
  await git(['-c', 'core.editor=true', 'rebase', '--continue'], vault);
  assert.equal((await git(['show', 'HEAD:notes.txt'], vault)).stdout, 'resolved\n');
});

test('a daily Claude plugin update preserves an install failure recorded during the update', async (t) => {
  const vaultPath = await fixture(t);
  const agent = 'claude';
  const deviceId = 'device';
  const selector = 'deploy@anthropic-plugin-directory';
  const local = path.join(vaultPath, '.skillsync-local', 'plugins');
  await mkdir(local, { recursive: true });
  await writeFile(path.join(local, 'claude.json'), JSON.stringify({
    version: 1,
    update_failure: 'previous daily update failure',
  }));
  await savePluginProfile({ vaultPath, name: 'shared', plugins: [selector], agent });
  await assignPluginProfile({ vaultPath, profile: 'shared', deviceId, agent });

  await updatePlugins({
    vaultPath,
    agent,
    targets: { marketplaces: [], plugins: ['other@anthropic-plugin-directory'] },
    runCommand: async () => {
      await syncPlugins({
        vaultPath,
        agent,
        deviceId,
        claudeConfigDir: vaultPath,
        commandAvailable: async () => true,
        runCommand: async (_command, args) => {
          if (args[1] === 'install') throw new Error('installation failed');
          return { stdout: '[]' };
        },
      });
    },
  });

  const state = await loadLocalPluginState(vaultPath, agent);
  assert.ok(state.failed[selector], 'the next daemon sync must remember the failed install');
  assert.deepEqual(state.update_errors, []);
});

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
