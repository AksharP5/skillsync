import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { scopedMock } from '../test-support/scoped-fs-mock.js';
import { loadLocalDevice } from '../src/core/device.js';
import {
  forkGlobalInstructionsProfile,
  globalInstructionsVaultPath,
  importGlobalInstructionsProfile,
  selectGlobalInstructionsProfile,
} from '../src/core/instructions.js';

const permissionsRequired = { skip: !process.getuid || process.getuid() === 0 };

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-fork-recovery-'));
  const secondDirectory = path.join(root, 'opencode');
  t.after(async () => {
    await chmod(path.dirname(first), 0o755);
    await chmod(secondDirectory, 0o755);
    await rm(root, { recursive: true, force: true });
  });
  const first = path.join(root, 'codex', 'AGENTS.md');
  const second = path.join(secondDirectory, 'AGENTS.md');
  await mkdir(path.dirname(first));
  await mkdir(secondDirectory);
  await writeFile(first, '# Complete original instructions\n');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
  await importGlobalInstructionsProfile({
    ...options, profile: 'original', sourcePath: first, targetPaths: [first, second],
  });
  return { options, first, second, secondDirectory };
}

test('a fork that fails before assignment releases its new name for the identical retry', permissionsRequired, async (t) => {
  const { options, first, second } = await fixture(t);
  await unlink(second);
  await writeFile(second, '# Editor replacement\n');
  const assignments = path.join(options.vaultPath, 'globals', 'assignments');
  await chmod(assignments, 0o555);
  const operation = () => forkGlobalInstructionsProfile({ ...options, profile: 'personal' });

  await assert.rejects(operation, { code: 'EACCES' });

  const destination = globalInstructionsVaultPath(options.vaultPath, 'personal');
  await assert.rejects(() => lstat(destination), { code: 'ENOENT' });
  assert.equal(await readFile(first, 'utf8'), '# Complete original instructions\n');
  assert.equal(await readFile(second, 'utf8'), '# Editor replacement\n');
  assert.equal((await loadLocalDevice(options.vaultPath, options.deviceId)).instructions.agents.profile, 'original');

  await chmod(assignments, 0o755);
  await operation();

  assert.equal((await loadLocalDevice(options.vaultPath, options.deviceId)).instructions.agents.profile, 'personal');
  assert.equal(await readFile(first, 'utf8'), '# Complete original instructions\n');
  assert.equal(await readFile(second, 'utf8'), '# Editor replacement\n');
});

for (const blockedIndex of [0, 1]) {
  test(`a fork that cannot apply destination ${blockedIndex + 1} retains the profile for selection`, permissionsRequired, async (t) => {
    const { options, first, second } = await fixture(t);
    const links = [first, second];
    const blockedDirectory = path.dirname(links[blockedIndex]);
    await chmod(blockedDirectory, 0o555);

    await assert.rejects(() => forkGlobalInstructionsProfile({ ...options, profile: 'personal' }), (error) => {
      assert.equal(error.cause?.code, 'EACCES');
      assert.match(error.message, /skillsync instructions use/);
      assert.match(error.message, /personal/);
      return true;
    });

    const destination = globalInstructionsVaultPath(options.vaultPath, 'personal');
    assert.equal(await readFile(destination, 'utf8'), '# Complete original instructions\n');
    const original = globalInstructionsVaultPath(options.vaultPath, 'original');
    for (const [i, link] of links.entries()) {
      assert.equal(await realpath(link), await realpath(i < blockedIndex ? destination : original));
      assert.equal(await readFile(link, 'utf8'), '# Complete original instructions\n');
    }
    const agents = (await loadLocalDevice(options.vaultPath, options.deviceId)).instructions.agents;
    assert.equal(agents.profile, 'personal');
    assert.equal(agents.applied_profile, 'original');

    await chmod(blockedDirectory, 0o755);
    await selectGlobalInstructionsProfile({ ...options, profile: 'personal' });

    assert.equal((await loadLocalDevice(options.vaultPath, options.deviceId)).instructions.agents.applied_profile, 'personal');
    for (const link of links) assert.equal(await realpath(link), await realpath(destination));
  });
}

test('failed unused-fork cleanup preserves both errors and the complete profile', permissionsRequired, async (t) => {
  const { options, second } = await fixture(t);
  await unlink(second);
  await writeFile(second, '# Editor replacement\n');
  const assignments = path.join(options.vaultPath, 'globals', 'assignments');
  await chmod(assignments, 0o555);
  const destination = globalInstructionsVaultPath(options.vaultPath, 'personal');
  const cleanupFailure = Object.assign(new Error('Injected profile cleanup failure'), { code: 'EIO' });
  await scopedMock(t, 'rm', async (originalRemove, file, ...args) => {
    if (file === destination) throw cleanupFailure;
    return originalRemove(file, ...args);
  }, async () => {
    await assert.rejects(() => forkGlobalInstructionsProfile({ ...options, profile: 'personal' }), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors[0].code, 'EACCES');
      assert.equal(error.errors[1], cleanupFailure);
      assert.ok(error.message.includes(destination));
      assert.match(error.message, /skillsync instructions use/);
      return true;
    });
  });
  await chmod(assignments, 0o755);
  assert.equal(await readFile(destination, 'utf8'), '# Complete original instructions\n');
  assert.equal(await readFile(second, 'utf8'), '# Editor replacement\n');
});
