import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { newDevice, saveDevice, setGlobalInstructionsProfile } from '../src/core/device.js';
import { commitAllIfChanged, git, gitPrivatePath } from '../src/core/git.js';
import {
  assignGlobalInstructionsProfile,
  globalInstructionsVaultPath,
  selectGlobalInstructionsProfile,
} from '../src/core/instructions.js';
import { ensureVault } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function cloneVault(remote, destination) {
  await git(['clone', remote, destination]);
  await git(['config', 'user.name', 'SkillSync Test'], destination);
  await git(['config', 'user.email', 'test@example.invalid'], destination);
  await git(['config', 'commit.gpgsign', 'false'], destination);
  await git(['config', 'core.hooksPath', '.git/hooks'], destination);
}

for (const [selected, applied] of [['shared', 'team'], ['team', 'shared']]) {
  test(`a rejected sync push preserves selected ${selected} and applied ${applied} profiles`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-profile-rebase-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const remote = path.join(root, 'remote.git');
    const vaultPath = path.join(root, 'sweeper');
    const other = path.join(root, 'other');
    const bodies = { team: '# Team instructions\n', shared: '# Shared\n' };
    const body = bodies[applied];
    const cursorBody = '---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n' + body;
    const cursorPath = path.join('globals', 'cursor', `${applied}.mdc`);
    await git(['init', '--bare', '-b', 'main', remote]);
    await cloneVault(remote, vaultPath);
    await ensureVault(vaultPath);
    const source = globalInstructionsVaultPath(vaultPath, 'team');
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, bodies.team);
    await writeFile(globalInstructionsVaultPath(vaultPath), bodies.shared);
    await writeFile(globalInstructionsVaultPath(vaultPath, 'unused'), '# Unused\n');
    await mkdir(path.join(vaultPath, path.dirname(cursorPath)), { recursive: true });
    await writeFile(path.join(vaultPath, cursorPath), cursorBody);
    await saveDevice(vaultPath, newDevice('sweeper'));
    await commitAllIfChanged(vaultPath, 'seed instruction profiles');
    await git(['push', '-u', 'origin', 'main'], vaultPath);
    await cloneVault(remote, other);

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

test('sync cannot publish a new assignment whose instructions profile was already removed upstream', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-profile-deleted-upstream-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  const cleaner = path.join(root, 'cleaner');
  const controller = path.join(root, 'controller');
  await git(['init', '--bare', '-b', 'main', remote]);
  await cloneVault(remote, cleaner);
  await ensureVault(cleaner);
  await saveDevice(cleaner, { ...newDevice('reader'), instructions: { version: 1 } });
  const source = globalInstructionsVaultPath(cleaner, 'team');
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, '# Team instructions\n');
  await commitAllIfChanged(cleaner, 'seed unused team instructions');
  await git(['push', '-u', 'origin', 'main'], cleaner);
  await cloneVault(remote, controller);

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
