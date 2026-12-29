import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { newDevice, saveDevice, setGlobalInstructionsProfile } from '../src/core/device.js';
import { commitAllIfChanged, git, gitPrivatePath, pullRebase } from '../src/core/git.js';
import {
  assignGlobalInstructionsProfile,
  globalInstructionsVaultPath,
  selectGlobalInstructionsProfile,
} from '../src/core/instructions.js';
import { ensureVault } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

for (const [selected, applied] of [['shared', 'team'], ['team', 'shared']]) {
  test(`a rejected sync push preserves selected ${selected} and applied ${applied} profiles`, async (t) => {
    const root = await tempDir(t, 'skillsync-profile-rebase-');
    const remote = path.join(root, 'remote.git');
    const vaultPath = path.join(root, 'sweeper');
    const other = path.join(root, 'other');
    const bodies = { team: '# Team instructions\n', shared: '# Shared\n' };
    const body = bodies[applied];
    const cursorBody = '---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n' + body;
    const cursorPath = path.join('globals', 'cursor', `${applied}.mdc`);
    await initGitVault(vaultPath, remote);
    await ensureVault(vaultPath);
    const source = globalInstructionsVaultPath(vaultPath, 'team');
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, bodies.team);
    await writeFile(globalInstructionsVaultPath(vaultPath), bodies.shared);
    await writeFile(globalInstructionsVaultPath(vaultPath, 'unused'), '# Unused\n');
    await mkdir(path.join(vaultPath, path.dirname(cursorPath)), { recursive: true });
    await writeFile(path.join(vaultPath, cursorPath), cursorBody);
    await saveDevice(vaultPath, newDevice('sweeper'));
    await publishGitVault(vaultPath, remote, 'seed instruction profiles');
    await git(['clone', remote, other]);

    const destination = path.join(root, 'other-config', 'AGENTS.md');
    const cursor = path.join(root, 'other-config', 'skillsync.mdc');
    await selectGlobalInstructionsProfile({
      vaultPath: other, deviceId: 'other', profile: applied, targetPaths: [destination, cursor],
    });
    await git(['checkout', 'HEAD', '--', globalInstructionsVaultPath('', selected), 'globals/agents/unused.md'], other);
    // Publish a new selection before the device applies it, keeping the old report.
    await setGlobalInstructionsProfile({ vaultPath: other, deviceId: 'other', profile: selected });
    await commitAllIfChanged(other, `select ${selected} and report ${applied} still applied`);
    // Publish the other device's commit after the sweeper commits its deletion.
    await writeFile(path.join(vaultPath, '.git', 'hooks', 'post-commit'), [
      '#!/bin/sh',
      'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX',
      'exec git -C "$(pwd)/../other" push',
      '',
    ].join('\n'), { mode: 0o755 });

    const result = await syncVault({ vaultPath, deviceId: 'sweeper' });

    assert.equal(result.rebasedBeforePush, true);
    assert.deepEqual(result.prunedInstructionProfiles, ['unused']);
    assert.equal((await git(['show', 'main:globals/agents/team.md'], remote)).stdout, bodies.team);
    assert.equal((await git(['show', `main:${cursorPath}`], remote)).stdout, cursorBody);
    assert.equal((await git(['show', 'main:globals/AGENTS.md'], remote)).stdout, bodies.shared);
    await assert.rejects(git(['cat-file', '-e', 'main:globals/agents/unused.md'], remote));
    await git(['pull', '--ff-only'], other);
    assert.equal(await readFile(destination, 'utf8'), body);
    assert.equal(await readFile(cursor, 'utf8'), cursorBody);

    const followUp = await syncVault({ vaultPath, deviceId: 'sweeper' });
    assert.equal(followUp.committed, false);
    const journal = await gitPrivatePath(vaultPath, 'swept-instruction-profiles.json');
    await assert.rejects(readFile(journal), { code: 'ENOENT' });
  });
}

async function interruptedCleanup(t) {
  const root = await tempDir(t, 'skillsync-profile-retry-');
  const remote = path.join(root, 'remote.git');
  const vaultPath = path.join(root, 'cleaner');
  const controller = path.join(root, 'controller');
  const profile = 'globals/agents/team.md';
  const rule = 'globals/cursor/team.mdc';
  await initGitVault(vaultPath, remote);
  await ensureVault(vaultPath);
  await saveDevice(vaultPath, { ...newDevice('reader'), instructions: { version: 1 } });
  await mkdir(path.join(vaultPath, 'globals', 'agents'), { recursive: true });
  await mkdir(path.join(vaultPath, 'globals', 'cursor'), { recursive: true });
  await writeFile(path.join(vaultPath, profile), '# Team\n');
  await writeFile(path.join(vaultPath, rule), 'Team rule\n');
  await publishGitVault(vaultPath, remote, 'seed team instructions');
  await git(['clone', remote, controller]);

  const options = { vaultPath, deviceId: 'cleaner' };
  const cleanup = await syncVault({ ...options, pushChanges: false });
  assert.deepEqual(cleanup.prunedInstructionProfiles, ['team']);
  await commitAllIfChanged(vaultPath, 'remove unused instructions');
  await assignGlobalInstructionsProfile({ vaultPath: controller, deviceId: 'reader', profile: 'team' });
  await commitAllIfChanged(controller, 'assign team to reader');
  await git(['push'], controller);

  // Stop after incorporating the assignment, before sync can restore the deleted files.
  await pullRebase(vaultPath);
  return { remote, vaultPath, profile, rule, options };
}

test('a --no-pull retry restores instructions assigned during cleanup before pushing', async (t) => {
  const { remote, profile, rule, options } = await interruptedCleanup(t);
  const retry = await syncVault({ ...options, pull: false });
  assert.equal(retry.pushed, true);
  assert.equal((await git(['show', `main:${profile}`], remote)).stdout, '# Team\n');
  assert.equal((await git(['show', `main:${rule}`], remote)).stdout, 'Team rule\n');
});

test('instruction recovery preserves a blocking folder and a draft saved only in the index', async (t) => {
  const { remote, vaultPath, profile, options } = await interruptedCleanup(t);
  const source = path.join(vaultPath, profile);
  const published = (await git(['rev-parse', 'main'], remote)).stdout;
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, 'Staged draft');
  await git(['add', '--', profile], vaultPath);
  await unlink(source);
  await assert.rejects(syncVault({ ...options, pull: false }), /staged changes.*team\.md/);
  assert.equal((await git(['show', `:${profile}`], vaultPath)).stdout, 'Staged draft');

  await git(['restore', '--staged', '--', profile], vaultPath);
  await mkdir(source);
  await writeFile(path.join(source, 'notes'), 'Local notes');
  await assert.rejects(syncVault({ ...options, pull: false }), /Cannot restore.*team\.md/);
  assert.equal(await readFile(path.join(source, 'notes'), 'utf8'), 'Local notes');
  assert.equal((await git(['rev-parse', 'main'], remote)).stdout, published);
});

test('sync cannot publish a new assignment whose instructions profile was already removed upstream', async (t) => {
  const root = await tempDir(t, 'skillsync-profile-deleted-upstream-');
  const remote = path.join(root, 'remote.git');
  const cleaner = path.join(root, 'cleaner');
  const controller = path.join(root, 'controller');
  await initGitVault(cleaner, remote);
  await ensureVault(cleaner);
  await saveDevice(cleaner, { ...newDevice('reader'), instructions: { version: 1 } });
  const source = globalInstructionsVaultPath(cleaner, 'team');
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, '# Team instructions\n');
  await publishGitVault(cleaner, remote, 'seed unused team instructions');
  await git(['clone', remote, controller]);

  await assignGlobalInstructionsProfile({ vaultPath: controller, deviceId: 'reader', profile: 'team' });
  await syncVault({ vaultPath: cleaner, deviceId: 'cleaner' });
  const published = (await git(['rev-parse', 'main'], remote)).stdout;

  for (const pull of [false, true]) {
    await assert.rejects(syncVault({ vaultPath: controller, pull }), /Instruction assignment.*missing profile: team/);
    assert.equal((await git(['rev-parse', 'main'], remote)).stdout, published);
  }
  await assert.rejects(git(['cat-file', '-e', 'main:globals/assignments/reader.json'], remote));

  await setGlobalInstructionsProfile({ vaultPath: controller, deviceId: 'reader', profile: null });
  assert.equal((await syncVault({ vaultPath: controller })).pushed, true);
  const { stdout } = await git(['show', 'main:globals/assignments/reader.json'], remote);
  assert.equal(JSON.parse(stdout).profile, null);
});
