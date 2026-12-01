import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { tempDir } from '../test-support/temp-dir.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';
import {
  addTarget,
  initializeLocalPathState,
  loadLocalDevice,
  removeTarget,
} from '../src/core/device.js';
import { writeJson } from '../src/core/fs.js';
import { git, gitPrivatePath } from '../src/core/git.js';
import { syncVault } from '../src/core/sync.js';

const permissionFailure = { skip: process.platform === 'win32' || !process.getuid || process.getuid() === 0 };

async function fixture(t, mode = 'symlink', gitBacked = false) {
  const root = await tempDir(t, 'skillsync-target-state-');
  if (gitBacked) await git(['init', '--quiet', path.join(root, 'vault')]);
  const seeded = await seedAssignedTarget(root, {
    targetDirectory: 'old', skills: { demo: '# Demo\n' }, mode, autoImport: false,
  });
  const { vaultPath, targetPath } = seeded;
  const nextTarget = path.join(root, 'new');
  const options = { ...seeded.options, pull: false, pushChanges: false };
  await syncVault(options);
  const files = {
    local: await gitPrivatePath(vaultPath, 'local', 'devices', 'local.json')
      || path.join(vaultPath, '.skillsync-local', 'devices', 'local.json'),
    reported: path.join(vaultPath, 'state', 'local.json'),
    desired: path.join(vaultPath, 'devices', 'local.json'),
  };
  // Failed saves preserve extension fields, whitespace and line endings.
  for (const [name, file] of Object.entries(files)) {
    const value = JSON.parse(await readFile(file, 'utf8'));
    const stored = { ...value, extension: { retained: name } };
    const content = JSON.stringify(stored, null, mode === 'copy' ? '\t' : undefined);
    await writeFile(file, content + '\r\n');
  }
  const unmanaged = path.join(targetPath, 'local-only.txt');
  await writeFile(unmanaged, 'Keep local\n');
  return { options, files, targetPath, nextTarget, mode, unmanaged };
}

async function state(files) {
  return Object.fromEntries(await Promise.all(Object.entries(files).map(async ([name, file]) => [
    name,
    await readFile(file, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }),
  ])));
}

async function projection(targetPath, mode) {
  const directory = path.join(targetPath, 'demo');
  if (mode === 'symlink') return readlink(directory);
  return {
    skill: await readFile(path.join(directory, 'SKILL.md'), 'utf8'),
    marker: await readFile(path.join(directory, '.skillsync-owned.json'), 'utf8'),
  };
}

async function assertAbsent(targetPath) {
  await assert.rejects(() => lstat(path.join(targetPath, 'demo')), { code: 'ENOENT' });
}

async function assertDeniedWrite(f, document, change, verifyProjection) {
  const before = await state(f.files);
  const directory = path.dirname(f.files[document]);
  await chmod(directory, 0o555);
  try {
    await assert.rejects(change, { code: 'EACCES' });
    assert.deepEqual(await state(f.files), before);
    await verifyProjection();
  } finally {
    await chmod(directory, 0o755);
  }
}

async function retryRemoval(f, deployed) {
  await syncVault(f.options);
  assert.deepEqual(await projection(f.targetPath, f.mode), deployed);
  await removeTarget({ ...f.options, name: 'codex' });
  await syncVault(f.options);
  await assertAbsent(f.targetPath);
}

async function failPrivateWrite(t, file, phase, operation) {
  const method = phase === 'after-rename' ? 'chmod' : 'rename';
  let injected = false;
  await scopedMock(t, method, async (original, ...args) => {
    const destination = method === 'rename' ? args[1] : args[0];
    if (!injected && destination === file) {
      injected = true;
      throw Object.assign(new Error(`Injected private write failure ${phase}`), { code: 'EIO' });
    }
    return original(...args);
  }, () => assert.rejects(operation, /Injected private write failure/));
  assert.equal(injected, true);
}

for (const mode of ['symlink', 'copy']) {
  test(`failed ${mode} target move preserves state and retries without duplicate projections`, permissionFailure, async (t) => {
    const f = await fixture(t, mode, mode === 'copy');
    const deployed = await projection(f.targetPath, mode);
    const move = () => addTarget({ ...f.options, name: 'codex', targetPath: f.nextTarget, mode, autoImport: false });
    await assertDeniedWrite(f, 'reported', move, async () => {
      assert.deepEqual(await projection(f.targetPath, mode), deployed);
    });

    await syncVault(f.options);
    assert.equal((await loadLocalDevice(f.options.vaultPath, 'local')).targets.codex.path, f.targetPath);
    await assertAbsent(f.nextTarget);
    await move();
    await syncVault(f.options);
    await syncVault(f.options);
    await assertAbsent(f.targetPath);
    assert.deepEqual(await projection(f.nextTarget, mode), deployed);
    assert.equal(await readFile(f.unmanaged, 'utf8'), 'Keep local\n');
  });

  for (const failure of ['reported', 'desired']) {
    test(`failed ${mode} target removal restores state when ${failure} cannot be written`, permissionFailure, async (t) => {
      const f = await fixture(t, mode);
      const deployed = await projection(f.targetPath, mode);
      await assertDeniedWrite(f, failure, () => removeTarget({ ...f.options, name: 'codex' }), async () => {
        assert.deepEqual(await projection(f.targetPath, mode), deployed);
      });

      await retryRemoval(f, deployed);
      const device = await loadLocalDevice(f.options.vaultPath, 'local');
      assert.equal(device.targets.codex, undefined);
      assert.deepEqual(device.installed, {});
      assert.equal(await readFile(f.unmanaged, 'utf8'), 'Keep local\n');
    });
  }
}

for (const phase of ['before-rename', 'after-rename']) {
  test(`private state failure ${phase} preserves target state and projections`, async (t) => {
    const f = await fixture(t, 'copy');
    const before = await state(f.files);
    const deployed = await projection(f.targetPath, f.mode);
    await failPrivateWrite(t, f.files.local, phase, () => removeTarget({ ...f.options, name: 'codex' }));

    assert.deepEqual(await state(f.files), before);
    assert.deepEqual(await projection(f.targetPath, f.mode), deployed);
    if (process.platform !== 'win32') assert.equal((await lstat(f.files.local)).mode & 0o777, 0o600);
    await retryRemoval(f, deployed);
  });
}

test('failed legacy target move restores the original manifest and removes a newly created report', permissionFailure, async (t) => {
  const f = await fixture(t);
  const device = await loadLocalDevice(f.options.vaultPath, 'local');
  await writeJson(f.files.desired, { ...device, extension: { retained: 'legacy' } });
  const local = JSON.parse(await readFile(f.files.local, 'utf8'));
  await writeJson(f.files.local, { ...local, version: 1 });
  await rm(f.files.reported);
  const deployed = await projection(f.targetPath, f.mode);
  const move = () => addTarget({ ...f.options, name: 'codex', targetPath: f.nextTarget, autoImport: false });
  await assertDeniedWrite(f, 'desired', move, async () => {
    assert.deepEqual(await projection(f.targetPath, f.mode), deployed);
  });

  await syncVault(f.options);
  await assertAbsent(f.nextTarget);
  await move();
  await syncVault(f.options);
  await assertAbsent(f.targetPath);
  assert.deepEqual(await projection(f.nextTarget, f.mode), deployed);
});

test('failed first target save removes newly created shared state and keeps initialized private paths', permissionFailure, async (t) => {
  const f = await fixture(t);
  await removeTarget({ ...f.options, name: 'codex' });
  await rm(f.files.reported);
  await rm(f.files.desired);
  await initializeLocalPathState(f.options);
  const add = () => addTarget({ ...f.options, name: 'codex', targetPath: f.nextTarget, autoImport: false });
  await assertDeniedWrite(f, 'desired', add, () => assertAbsent(f.nextTarget));
  await add();
  assert.equal((await loadLocalDevice(f.options.vaultPath, 'local')).targets.codex.path, f.nextTarget);
});
