import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { seedReadmeVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import {
  addTarget,
  initializeLocalPathState,
  installSkill,
  loadDevice,
  loadLocalDevice,
  planLinks,
  scanTargets,
} from '../src/core/device.js';
import { gitPrivatePath } from '../src/core/git.js';
import { ensureVault, rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function createInvalidRoot(root, kind, location) {
  await mkdir(path.dirname(location), { recursive: true });
  if (kind === 'broken-symlink') {
    await symlink(path.join(root, 'missing-target'), location, 'dir');
    return /is a broken symlink:.*missing-target/;
  }
  if (kind === 'symlink-loop') {
    const other = `${location}-loop`;
    await symlink(other, location, 'dir');
    await symlink(location, other, 'dir');
    return /has a symlink loop:/;
  }
  if (kind === 'regular-file') {
    await writeFile(location, 'keep local file\n');
    return /is not a directory:/;
  }
  if (kind === 'symlink-to-file') {
    const file = path.join(root, `${path.basename(location)}-file.txt`);
    await writeFile(file, 'keep linked file\n');
    await symlink(file, location);
    return /is not a directory:/;
  }
  throw new Error(`Unknown invalid root kind: ${kind}`);
}

async function seedCliDevice(t, prefix = 'skillsync-root-validation-') {
  const home = await tempDir(t, prefix);
  const vault = path.join(home, '.skillsync', 'repo');
  const remote = path.join(home, '.skillsync', 'remote.git');
  const deviceId = 'local';
  await seedReadmeVault(vault, remote);
  await ensureVault(vault);
  await initializeLocalPathState({ vaultPath: vault, deviceId });
  await writeCliConfig(home, vault, deviceId);
  return { home, vault, remote, deviceId, options: { vaultPath: vault, deviceId } };
}

test('target configuration rejects broken symlinks, symlink loops, and files at install or scan roots', async (t) => {
  const { home, vault, deviceId, options } = await seedCliDevice(t, 'skillsync-root-config-');
  const validDir = path.join(home, 'valid-dir');
  await mkdir(validDir, { recursive: true });

  for (const kind of ['broken-symlink', 'symlink-loop', 'regular-file', 'symlink-to-file']) {
    const badInstall = path.join(home, `install-${kind}`);
    const installPattern = await createInvalidRoot(home, kind, badInstall);
    await assert.rejects(
      runCli(home, ['target', 'add', 'codex', badInstall]),
      (error) => {
        assert.match(error.stderr, /Skill target/);
        assert.match(error.stderr, installPattern);
        return true;
      },
    );

    const badScan = path.join(home, `scan-${kind}`);
    const scanPattern = await createInvalidRoot(home, kind, badScan);
    await assert.rejects(
      runCli(home, ['target', 'add', 'codex', validDir, '--scan-path', badScan]),
      (error) => {
        assert.match(error.stderr, /Scan path/);
        assert.match(error.stderr, scanPattern);
        return true;
      },
    );
  }

  // Ancestor broken symlinks, symlink loops, and regular files are also rejected.
  const brokenParent = path.join(home, 'broken-parent');
  await symlink(path.join(home, 'absent-parent'), brokenParent, 'dir');
  await assert.rejects(
    addTarget({ ...options, name: 'codex', targetPath: path.join(brokenParent, 'skills') }),
    /Skill target is a broken symlink:.*via .*broken-parent -> .*absent-parent/,
  );

  const loopParent = path.join(home, 'loop-parent');
  await symlink(loopParent, loopParent, 'dir');
  await assert.rejects(
    addTarget({ ...options, name: 'codex', targetPath: validDir, scanPath: path.join(loopParent, 'skills') }),
    /Scan path has a symlink loop:.*via .*loop-parent -> .*loop-parent/,
  );

  const fileParent = path.join(home, 'file-parent');
  await writeFile(fileParent, 'not a directory\n');
  await assert.rejects(
    addTarget({ ...options, name: 'codex', targetPath: path.join(fileParent, 'skills') }),
    /Skill target is not a directory:/,
  );

  assert.deepEqual((await loadLocalDevice(vault, deviceId)).targets, {});
});

for (const [role, kind] of [
  ['install', 'symlink-loop'],
  ['scan', 'broken-symlink'],
  ['install-with-separate-scan', 'regular-file'],
]) {
  test(`CLI scan, sync --dry-run, and sync fail closed when a configured ${role} root becomes a ${kind}`, async (t) => {
    const { home, vault, deviceId, options } = await seedCliDevice(t, `skillsync-root-${role}-${kind}-`);
    await makeSkill(path.join(vault, 'skills'), 'deployed', '# Deployed skill\n');
    await makeSkill(path.join(vault, 'skills'), 'protected', '# Protected by local inventory\n');
    await rebuildRegistry(vault);
    await setVaultPolicy({ vaultPath: vault, name: 'delete_unassigned_skills', enabled: true });

    const healthyRoot = path.join(home, 'healthy');
    const installRoot = path.join(home, 'agent-install');
    const separateScanRoot = role === 'install' ? undefined : path.join(home, 'agent-scan');
    await mkdir(healthyRoot, { recursive: true });
    await mkdir(installRoot, { recursive: true });
    if (separateScanRoot) await mkdir(separateScanRoot, { recursive: true });
    await makeSkill(separateScanRoot || installRoot, 'protected', '# Local protected skill\n');
    await makeSkill(healthyRoot, 'local-keep', '# Keep sibling content\n');

    await addTarget({ ...options, name: 'healthy', targetPath: healthyRoot });
    await addTarget({
      ...options,
      name: 'custom',
      targetPath: installRoot,
      scanPath: separateScanRoot,
      autoImport: false,
    });
    await installSkill({ ...options, skillName: 'deployed', targets: ['custom', 'healthy'] });
    await syncVault({ ...options, pull: false, pushChanges: false });

    const stateReportPath = path.join(vault, 'state', `${deviceId}.json`);
    const localStatePath = await gitPrivatePath(vault, 'local', 'devices', `${deviceId}.json`);
    const reportBefore = await readFile(stateReportPath, 'utf8');
    const localBefore = await readFile(localStatePath, 'utf8');
    assert.ok(JSON.parse(reportBefore).detected.custom.some((skill) => skill.name === 'protected'));

    // Break the chosen root after configuration and baseline sync.
    const brokenRoot = role === 'scan' ? separateScanRoot : installRoot;
    const expectedLabel = role === 'scan' ? /Scan path/ : /Skill target/;
    await rm(brokenRoot, { recursive: true, force: true });
    const expectedKind = await createInvalidRoot(home, kind, brokenRoot);
    await makeSkill(healthyRoot, 'pending', '# Not adopted yet\n');

    const expectedError = (error) => {
      const text = `${error.stderr || ''}${error.message || ''}`;
      assert.match(text, expectedLabel);
      assert.match(text, expectedKind);
      assert.doesNotMatch(error.stdout || '', /create (symlink|copy)|Detected 0 local skills/);
      return true;
    };

    await assert.rejects(runCli(home, ['scan']), expectedError);
    await assert.rejects(runCli(home, ['scan', '--json']), expectedError);
    await assert.rejects(runCli(home, ['sync', '--dry-run']), expectedError);
    await assert.rejects(runCli(home, ['sync', '--no-pull']), expectedError);
    await assert.rejects(planLinks(options), expectedError);
    await assert.rejects(scanTargets(options), expectedError);
    await assert.rejects(syncVault({ ...options, pull: true, pushChanges: false }), expectedError);

    // Inventory, unassigned vault skill, sibling content, and the broken path itself remain untouched.
    await assert.rejects(readFile(path.join(vault, 'skills', 'pending', 'SKILL.md')), { code: 'ENOENT' });
    assert.equal(await readFile(stateReportPath, 'utf8'), reportBefore);
    assert.equal(await readFile(localStatePath, 'utf8'), localBefore);
    assert.equal(
      await readFile(path.join(vault, 'skills', 'protected', 'SKILL.md'), 'utf8'),
      '# Protected by local inventory\n',
    );
    assert.equal(
      await readFile(path.join(healthyRoot, 'local-keep', 'SKILL.md'), 'utf8'),
      '# Keep sibling content\n',
    );
    assert.equal(
      await readFile(path.join(healthyRoot, 'deployed', 'SKILL.md'), 'utf8'),
      '# Deployed skill\n',
    );
    if (kind === 'regular-file') {
      assert.equal(await readFile(brokenRoot, 'utf8'), 'keep local file\n');
    } else {
      assert.ok(await readlink(brokenRoot));
    }

    // Repairing the root restores scan, dry-run, and sync cleanly.
    await rm(brokenRoot, { force: true });
    await mkdir(brokenRoot, { recursive: true });
    await makeSkill(separateScanRoot || installRoot, 'protected', '# Local protected skill\n');
    const { stdout: scanOut } = await runCli(home, ['scan', '--json']);
    assert.ok(JSON.parse(scanOut).skills.some((skill) => skill.target === 'custom' && skill.name === 'protected'));
    await runCli(home, ['sync', '--dry-run']);
    await runCli(home, ['sync', '--no-pull']);
    assert.equal(
      await readFile(path.join(installRoot, 'deployed', 'SKILL.md'), 'utf8'),
      '# Deployed skill\n',
    );
  });
}

test('missing ordinary directories, compatible symlink aliases, and broken nested links remain supported', async (t) => {
  const { home, vault, deviceId, options } = await seedCliDevice(t, 'skillsync-root-valid-');
  await makeSkill(path.join(vault, 'skills'), 'alpha', '# Alpha skill\n');
  await rebuildRegistry(vault);

  const missingInstall = path.join(home, 'not-created-yet', 'skills');
  const realDir = path.join(home, 'real-agent-skills');
  const aliasDir = path.join(home, 'alias-agent-skills');
  const realParent = path.join(home, 'real-parent');
  const aliasParent = path.join(home, 'alias-parent');
  await mkdir(realDir, { recursive: true });
  await mkdir(realParent, { recursive: true });
  await symlink(realDir, aliasDir, 'dir');
  await symlink(realParent, aliasParent, 'dir');
  await makeSkill(realDir, 'local-alias', '# Local via alias\n');
  const brokenNested = path.join(realDir, 'dangling-skill');
  await symlink('../missing-nested-skill', brokenNested, 'dir');

  await runCli(home, ['target', 'add', 'missing-target', missingInstall, '--no-auto-adopt']);
  await runCli(home, ['target', 'add', 'aliased', aliasDir, '--no-auto-adopt']);
  await runCli(home, ['target', 'add', 'alias-missing', path.join(aliasParent, 'future-skills'), '--no-auto-adopt']);
  await installSkill({ ...options, skillName: 'alpha', targets: ['missing-target', 'aliased', 'alias-missing'] });

  const { stdout: scanJson } = await runCli(home, ['scan', '--json']);
  const parsed = JSON.parse(scanJson);
  assert.deepEqual(parsed.skills.map((skill) => [skill.target, skill.name]), [['aliased', 'local-alias']]);
  assert.deepEqual(parsed.brokenLinks, [
    { target: 'aliased', path: path.join(aliasDir, 'dangling-skill'), destination: '../missing-nested-skill' },
  ]);

  const { stdout: dryRunOut, stderr: dryRunErr } = await runCli(home, ['sync', '--dry-run']);
  assert.match(dryRunOut, /create symlink:.*not-created-yet\/skills\/alpha/);
  assert.match(dryRunOut, /create symlink:.*alias-agent-skills\/alpha/);
  assert.match(dryRunOut, /create symlink:.*alias-parent\/future-skills\/alpha/);
  assert.match(dryRunErr, /Broken skill link \[aliased\]: .*dangling-skill -> \.\.\/missing-nested-skill/);

  const { stderr: syncErr } = await runCli(home, ['sync', '--no-pull']);
  assert.match(syncErr, /Broken skill link \[aliased\]: .*dangling-skill -> \.\.\/missing-nested-skill/);
  assert.equal(await readFile(path.join(missingInstall, 'alpha', 'SKILL.md'), 'utf8'), '# Alpha skill\n');
  assert.equal(await readFile(path.join(aliasDir, 'alpha', 'SKILL.md'), 'utf8'), '# Alpha skill\n');
  assert.equal(await readFile(path.join(realParent, 'future-skills', 'alpha', 'SKILL.md'), 'utf8'), '# Alpha skill\n');
  assert.equal(await readlink(brokenNested), '../missing-nested-skill');
  assert.ok((await loadDevice(vault, deviceId)).detected.aliased.some((skill) => skill.name === 'alpha'));
});

for (const nested of [false, true]) {
  test(`sync checks ${nested ? 'overlapping targets' : 'shared target modes'} before adopting any skills`, async (t) => {
    const { home, vault, deviceId, options } = await seedCliDevice(t);
    const first = path.join(home, 'first');
    const second = path.join(home, 'second');
    await mkdir(first);
    await addTarget({ ...options, name: 'first', targetPath: first });
    await addTarget({ ...options, name: 'second', targetPath: second, mode: 'copy', autoImport: false });
    await syncVault({ ...options, pull: false, pushChanges: false });

    const shared = nested ? path.join(first, 'subfolder') : first;
    await mkdir(shared, { recursive: true });
    await symlink(shared, second, 'dir');
    const fresh = await makeSkill(first, 'fresh', '# Local work\n');
    const expected = nested ? /targets cannot overlap/ : /must use the same projection mode/;
    await assert.rejects(runCli(home, ['sync', '--dry-run']), expected);
    await assert.rejects(runCli(home, ['sync', '--no-pull']), expected);
    await assert.rejects(readFile(path.join(vault, 'skills', 'fresh', 'SKILL.md')), { code: 'ENOENT' });
    assert.equal((await loadLocalDevice(vault, deviceId)).installed.fresh, undefined);
    assert.equal(await readFile(path.join(fresh, 'SKILL.md'), 'utf8'), '# Local work\n');
  });
}

for (const [kind, operation] of [['regular-file', 'remove'], ['symlink-loop', 'move']]) {
  test(`target ${operation} leaves a ${kind} at the old location untouched`, async (t) => {
    const { home, options, vault, deviceId } = await seedCliDevice(t);
    const old = path.join(home, 'original');
    const replacement = path.join(home, 'replacement');
    await addTarget({ ...options, name: 'custom', targetPath: old });
    await createInvalidRoot(home, kind, old);

    if (operation === 'move') {
      const link = await readlink(old);
      await runCli(home, ['target', 'add', 'custom', replacement]);
      assert.equal((await loadLocalDevice(vault, deviceId)).targets.custom.path, replacement);
      assert.equal(await readlink(old), link);
    } else {
      await runCli(home, ['target', 'remove', 'custom']);
      assert.equal((await loadLocalDevice(vault, deviceId)).targets.custom, undefined);
      assert.equal(await readFile(old, 'utf8'), 'keep local file\n');
    }
    await runCli(home, ['sync', '--dry-run']);
  });
}

test('removing a healthy target finishes locally when a sibling link loops and blocks sync', async (t) => {
  const { home, vault, deviceId, options } = await seedCliDevice(t);
  const healthy = path.join(home, 'healthy');
  const sibling = path.join(home, 'sibling');
  const projection = path.join(healthy, 'example');
  await makeSkill(path.join(vault, 'skills'), 'example');
  await rebuildRegistry(vault);
  await addTarget({ ...options, name: 'healthy', targetPath: healthy });
  await addTarget({ ...options, name: 'sibling', targetPath: sibling });
  await installSkill({ ...options, skillName: 'example', targets: ['healthy'] });
  await syncVault({ ...options, pull: false, pushChanges: false });
  assert.equal(await readFile(path.join(projection, 'SKILL.md'), 'utf8'), '# Skill\n');
  await symlink(sibling, sibling, 'dir');

  await assert.rejects(runCli(home, ['target', 'remove', 'healthy']), (error) => {
    assert.match(error.stderr, /Removed target healthy locally/);
    assert.match(error.stderr, /Skill target has a symlink loop: .*sibling/);
    return true;
  });
  assert.deepEqual(Object.keys((await loadLocalDevice(vault, deviceId)).targets), ['sibling']);
  await assert.rejects(readlink(projection), { code: 'ENOENT' });
  assert.equal(await readlink(sibling), sibling);

  await rm(sibling);
  await runCli(home, ['sync']);
  assert.equal((await loadLocalDevice(vault, deviceId)).targets.healthy, undefined);
});
