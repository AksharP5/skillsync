import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { publishGitVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { writeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import {
  addTarget,
  applyLinks,
  initializeLocalPathState,
  installSkill,
  loadDevice,
  loadLocalDevice,
  scanTargets,
  uninstallSkill,
  uninstallSkills,
} from '../src/core/device.js';
import { git, gitPrivatePath } from '../src/core/git.js';
import { rebuildRegistry } from '../src/core/registry.js';

const standaloneContent = '# Standalone demo\n';

async function fixture(t, { mode = 'symlink', scanParent = false, scanAlias = false, targetAlias = false, pendingConflict = false,
  action = 'uninstall', confirmed = true, allowConfirmation = true, replacementOnConfirm,
  selected = ['demo'], changed = 'demo' } = {}) {
  const root = await tempDir(t, 'skillsync-local-management-');
  const home = path.join(root, 'home');
  const vaultPath = path.join(root, 'vault');
  const remote = path.join(root, 'remote.git');
  const scanRoot = path.join(root, 'target');
  const targetRoot = targetAlias ? path.join(root, 'target-alias') : scanRoot;
  const targetPath = scanParent ? path.join(targetRoot, 'personal') : targetRoot;
  const scanPath = scanAlias ? path.join(root, 'scan-alias') : scanRoot;
  const options = { vaultPath, deviceId: 'local' };
  await git(['init', '--bare', remote]);
  await git(['init', '-b', 'main', vaultPath]);
  await writeSkill(path.join(vaultPath, 'skills', 'demo'), '# Vault demo\n');
  await rebuildRegistry(vaultPath);
  if (scanAlias) {
    await mkdir(scanRoot, { recursive: true });
    await symlink(scanRoot, scanPath, 'dir');
  }
  if (targetAlias) {
    await mkdir(scanRoot, { recursive: true });
    await symlink(scanRoot, targetRoot, 'dir');
  }
  if (pendingConflict) await writeSkill(path.join(targetPath, 'demo'), standaloneContent);
  await addTarget({ ...options, name: 'codex', targetPath, scanPath: scanParent || scanAlias || targetAlias ? scanPath : undefined, mode, autoImport: false });
  await installSkill({ ...options, skillName: 'demo', targets: ['codex'] });
  if (pendingConflict) await assert.rejects(applyLinks(options), /Refusing to overwrite unmanaged target path/);
  else await applyLinks(options);
  await publishGitVault(vaultPath, remote, 'seed fixture');

  await writeCliConfig(home, vaultPath, 'local');
  const confirmationMessage = action === 'update'
    ? `Replace ${selected.length} local detected skill folder${selected.length === 1 ? '' : 's'} with vault-managed links/copies?`
    : `Uninstall ${selected.join(', ')} from this device?`;
  const preload = await writePromptPreload(root, `import { writeFile } from 'node:fs/promises';
let menus = 0;
export async function select({message}) {
  if (message === 'SkillSync') return menus++ === 0 ? 'installed' : 'quit';
  if (message === ${JSON.stringify(`Manage ${selected.length} selected skill${selected.length === 1 ? '' : 's'}`)}) return ${JSON.stringify(action)};
  throw Error('Unexpected select: ' + message);
}
export async function checkbox({message}) {
  if (message.startsWith('Local skills on ')) return ${JSON.stringify(selected)};
  throw Error('Unexpected checkbox: ' + message);
}
export async function confirm({message, default: defaultValue}) {
  if (!${JSON.stringify(allowConfirmation)}) throw Error('Unexpected replacement confirmation');
  if (message !== ${JSON.stringify(confirmationMessage)} || defaultValue !== false) throw Error('Unexpected confirmation');
  ${replacementOnConfirm === undefined ? '' : `await writeFile(${JSON.stringify(path.join(targetPath, changed, 'SKILL.md'))}, ${JSON.stringify(replacementOnConfirm)});`}
  return ${JSON.stringify(confirmed)};
}

export async function input() { throw Error('Unexpected input'); }
`);
  const cli = (...args) => runCli(home, args, { timeout: 15000 });
  const uninstall = () => runCli(home, [], { nodeArgs: ['--import', preload], timeout: 15000 });
  return { root, home, vaultPath, scanRoot, scanPath, targetPath, options, cli, uninstall };
}

for (const mode of ['symlink', 'copy']) {
  test(`scan directory aliases preserve ownership of the configured ${mode} projection`, async (t) => {
    const { targetPath, vaultPath, options, cli } = await fixture(t, { mode, scanParent: true, scanAlias: true });
    const nested = path.join(targetPath, 'nested');
    await mkdir(nested);
    await symlink(path.join(vaultPath, 'skills', 'demo'), path.join(nested, 'demo'), 'dir');
    await scanTargets(options);

    const { stdout } = await cli('scan', '--json');
    assert.deepEqual(JSON.parse(stdout).skills.map(({ path: skillPath, managed }) => ({ path: skillPath, managed })), [
      { path: 'personal/demo', managed: true },
      { path: 'personal/nested/demo', managed: false },
    ]);
  });

  test(`same-named local folders stay unmanaged beside a ${mode} projection`, async (t) => {
    const { targetPath, scanRoot, vaultPath, options, cli, uninstall } = await fixture(t, { mode, scanParent: mode === 'copy' });
    const duplicate = path.join(targetPath, 'nested', 'demo');
    await writeSkill(duplicate, standaloneContent);
    await scanTargets(options);

    await t.test('scan classifies only the configured projection path as managed', async () => {
      const { stdout } = await cli('scan', '--json');
      const relative = (directory) => path.relative(scanRoot, directory).split(path.sep).join('/');
      assert.deepEqual(JSON.parse(stdout).skills, [
        { name: 'demo', target: 'codex', path: relative(path.join(targetPath, 'demo')), in_vault: true, managed: true, new: false },
        { name: 'demo', target: 'codex', path: relative(duplicate), in_vault: true, managed: false, new: false },
      ]);
    });

    await t.test('confirmed uninstall removes both paths and warns about the standalone folder', async () => {
      const { stdout } = await uninstall();
      await assert.rejects(lstat(duplicate), { code: 'ENOENT' });
      await assert.rejects(lstat(path.join(targetPath, 'demo')), { code: 'ENOENT' });
      assert.match(stdout, /Local-only detected folders are not SkillSync-managed/);
      assert.match(stdout, /Removed demo from this device/);
      assert.deepEqual((await loadLocalDevice(vaultPath, 'local')).installed, {});
      assert.equal(await readFile(path.join(vaultPath, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Vault demo\n');
    });
  });
}

for (const alias of [null, 'scanAlias', 'targetAlias']) {
  test(`uninstall preserves outside and symlinked detections with ${alias || 'direct paths'}`, async (t) => {
    const { root, targetPath, scanRoot, options, cli, uninstall } = await fixture(t, { scanParent: true, ...(alias ? { [alias]: true } : {}) });
    const sibling = path.join(scanRoot, 'other', 'demo');
    const external = path.join(root, 'external');
    await writeSkill(sibling, standaloneContent);
    const externalBody = '---\nname: demo\n---\n# External demo\n';
    await writeSkill(path.join(external, 'demo'), externalBody);
    const leafAlias = path.join(targetPath, 'alias');
    await symlink(path.join(external, 'demo'), leafAlias, 'dir');
    await symlink(external, path.join(targetPath, 'linked'), 'dir');
    await scanTargets(options);

    const { stdout: scan } = await cli('scan', '--json');
    const skills = JSON.parse(scan).skills;
    assert.deepEqual(skills.filter((skill) => skill.managed).map((skill) => skill.path), ['personal/demo']);
    assert.equal(skills.length, 4);
    const { stdout } = await uninstall();

    assert.match(stdout, /Local-only detected folders are not SkillSync-managed/);
    await assert.rejects(lstat(path.join(targetPath, 'demo')), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(sibling, 'SKILL.md'), 'utf8'), '# Standalone demo\n');
    assert.equal(await readFile(path.join(external, 'demo', 'SKILL.md'), 'utf8'), externalBody);
    assert.equal((await lstat(leafAlias)).isSymbolicLink(), true);
    assert.equal((await lstat(path.join(targetPath, 'linked'))).isSymbolicLink(), true);
  });

  test(`uninstall never removes the install root itself with ${alias || 'direct paths'}`, async (t) => {
    const { targetPath, options, cli, uninstall } = await fixture(t, alias ? { [alias]: true } : {});
    const body = '---\nname: demo\n---\n# Root skill\n';
    await writeSkill(targetPath, body);
    await scanTargets(options);

    const { stdout: scan } = await cli('scan', '--json');
    assert.deepEqual(JSON.parse(scan).skills, [
      { name: 'demo', target: 'codex', path: '.', in_vault: true, managed: false, new: false },
    ]);
    const { stdout } = await uninstall();

    assert.match(stdout, /Local-only detected folders are not SkillSync-managed/);
    assert.equal(await readFile(path.join(targetPath, 'SKILL.md'), 'utf8'), body);
    await assert.rejects(lstat(path.join(targetPath, 'demo')), { code: 'ENOENT' });
  });
}

test('one menu uninstall removes shortcut and global assignments in one revision', async (t) => {
  const { options, vaultPath, targetPath, uninstall } = await fixture(t, { selected: ['demo', 'global-only'] });
  for (const name of ['global-only', 'keep']) {
    await writeSkill(path.join(vaultPath, 'skills', name), `# ${name}\n`);
  }
  await rebuildRegistry(vaultPath);
  await installSkill({ ...options, skillName: 'global-only', targets: ['global'] });
  await installSkill({ ...options, skillName: 'keep', targets: ['codex'] });
  await applyLinks(options);
  await scanTargets(options);
  const before = await loadDevice(vaultPath, 'local');

  const { stdout } = await uninstall();
  assert.match(stdout, /Removed demo, global-only from this device/);
  const after = await loadDevice(vaultPath, 'local');
  assert.equal(after.desired_generation, before.desired_generation + 1);
  assert.equal(after.applied_generation, after.desired_generation);
  assert.deepEqual(after.installed, { keep: ['codex'] });
  assert.deepEqual(after.global_installed, []);
  assert.deepEqual(await readdir(targetPath), ['keep']);
});

test('a refused install does not make the conflicting local folder managed', async (t) => {
  const { targetPath, options, cli, uninstall } = await fixture(t, { pendingConflict: true });
  await scanTargets(options);

  await t.test('scan reports the pending assignment path as unmanaged', async () => {
    const { stdout } = await cli('scan', '--json');
    assert.deepEqual(JSON.parse(stdout).skills, [
      { name: 'demo', target: 'codex', path: 'demo', in_vault: true, managed: false, new: false },
    ]);
  });

  await t.test('confirmed uninstall removes the conflicting local folder', async () => {
    const { stdout } = await uninstall();
    assert.match(stdout, /Local-only detected folders are not SkillSync-managed/);
    assert.match(stdout, /Removed demo from this device/);
    await assert.rejects(lstat(path.join(targetPath, 'demo')), { code: 'ENOENT' });
  });
});

test('confirmed uninstall preserves a different skill that replaced a saved detection', async (t) => {
  const { options, targetPath, uninstall } = await fixture(t, { pendingConflict: true });
  await scanTargets(options);
  const skillFile = path.join(targetPath, 'demo', 'SKILL.md');
  const replacement = '---\nname: other-skill\n---\n# Replacement skill\n';
  await writeFile(skillFile, replacement);

  const { stdout } = await uninstall();

  assert.match(stdout, /Skipped .*demo: the detected skill changed/);
  assert.equal(await readFile(skillFile, 'utf8'), replacement);
});

test('confirmed update preserves a different skill placed at the destination during the prompt', async (t) => {
  const replacement = '---\nname: other-skill\n---\n# Replacement skill\n';
  const { options, targetPath, uninstall: update } = await fixture(t, {
    action: 'update', pendingConflict: true, replacementOnConfirm: replacement,
  });
  await scanTargets(options);

  const { stdout } = await update();

  assert.match(stdout, /Skipped .*demo: the detected skill changed/);
  assert.doesNotMatch(stdout, /Updated from vault/);
  assert.equal(await readFile(path.join(targetPath, 'demo', 'SKILL.md'), 'utf8'), replacement);
});

for (const changed of ['demo', 'second']) {
  test(`updating two selected skills skips only ${changed} when its local identity changes`, async (t) => {
    const replacement = '---\nname: unrelated\n---\n# Keep this file\n';
    const { options, targetPath, vaultPath, uninstall: update } = await fixture(t, {
      action: 'update', pendingConflict: true, replacementOnConfirm: replacement,
      selected: ['demo', 'second'], changed,
    });
    await uninstallSkill({ ...options, skillName: 'demo' });
    await writeSkill(path.join(vaultPath, 'skills', 'second'), '# Vault second\n');
    await writeSkill(path.join(targetPath, 'second'), standaloneContent);
    await rebuildRegistry(vaultPath);
    await scanTargets(options);

    const { stdout } = await update();
    const updated = changed === 'demo' ? 'second' : 'demo';
    assert.ok(stdout.includes(`Updated from vault: ${updated}.`), stdout);
    assert.ok(stdout.includes(`${changed}: the detected skill changed`), stdout);
    assert.equal(await readFile(path.join(targetPath, changed, 'SKILL.md'), 'utf8'), replacement);
    assert.equal(await readFile(path.join(targetPath, updated, 'SKILL.md'), 'utf8'), `# Vault ${updated}\n`);
    assert.deepEqual((await loadDevice(vaultPath, options.deviceId)).installed, { [updated]: ['codex'] });
  });
}

for (const assigned of [true, false]) {
  test(`uninstall protects an edited owned copy with its assignment ${assigned ? 'present' : 'already removed'}`, async (t) => {
    const { targetPath, options, cli, uninstall } = await fixture(t, { mode: 'copy' });
    const duplicate = path.join(targetPath, 'nested', 'demo');
    await writeSkill(duplicate, standaloneContent);
    await writeFile(path.join(targetPath, 'demo', 'SKILL.md'), '# Local edit\n');
    if (!assigned) await uninstallSkill({ ...options, skillName: 'demo' });
    await scanTargets(options);
    const { stdout: scan } = await cli('scan', '--json');
    assert.deepEqual(JSON.parse(scan).skills.filter((skill) => skill.managed).map((skill) => skill.path), ['demo']);

    await assert.rejects(uninstall(), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Managed copy has local changes/);
      assert.match(error.stdout, /Local-only detected folders are not SkillSync-managed/);
      assert.doesNotMatch(error.stdout, /Removed demo from this device/);
      return true;
    });
    assert.equal(await readFile(path.join(targetPath, 'demo', 'SKILL.md'), 'utf8'), '# Local edit\n');
    await assert.rejects(lstat(duplicate), { code: 'ENOENT' });
  });
}

const composedTarget = 'café';
const decomposedTarget = 'cafe\u0301';
for (const [order, extraTargets] of [
  ['single target', []],
  ['NFC first', [composedTarget, decomposedTarget]],
  ['NFD first', [decomposedTarget, composedTarget]],
]) {
  test(`installed lists path-free device reports in stable target order (${order})`, async (t) => {
    const { root, home, vaultPath, targetPath, options, cli } = await fixture(t);
    for (const [index, name] of extraTargets.entries()) {
      const directory = path.join(root, `extra-target-${index}`);
      await writeSkill(path.join(directory, 'demo'), standaloneContent);
      await addTarget({ ...options, name, targetPath: directory, autoImport: false });
    }
    await scanTargets(options);
    const shared = await loadDevice(vaultPath, 'local');
    for (const name of ['codex', ...extraTargets]) {
      assert.equal(shared.targets[name].path, undefined);
      assert.equal(shared.detected[name][0].path, undefined);
    }

    const targets = extraTargets.length ? [decomposedTarget, composedTarget, 'codex'] : ['codex'];
    const label = `- demo  [managed: codex | local: ${targets.join(', ')} | in vault]`;
    const local = await cli('installed');
    assert.ok(local.stdout.split('\n').includes(label), local.stdout);
    assert.ok(local.stdout.includes(`codex: ${path.join(targetPath, 'demo')} -> ${path.join(vaultPath, 'skills', 'demo')}`));

    await initializeLocalPathState({ vaultPath, deviceId: 'controller' });
    await writeFile(path.join(home, '.config', 'skillsync', 'config.json'), JSON.stringify({
      version: 1, repoPath: vaultPath, deviceId: 'controller',
    }));
    const remote = await cli('installed', '--device', 'local');
    assert.ok(remote.stdout.split('\n').includes(label), remote.stdout);
    assert.ok(!remote.stdout.includes(root), remote.stdout);
  });
}

for (const restriction of ['assets', 'parent']) {
  test(`uninstall refuses read-only standalone ${restriction} before changing files or assignments`, {
    skip: !process.getuid || process.getuid() === 0,
  }, async (t) => {
    const { targetPath, vaultPath, options, uninstall } = await fixture(t);
    const writable = path.join(targetPath, 'a-local', 'demo');
    const guarded = path.join(targetPath, 'z-local', 'demo');
    await writeSkill(writable, standaloneContent);
    await writeSkill(guarded, standaloneContent);
    await writeFile(path.join(guarded, 'notes.md'), '# Keep these notes\n');
    const assets = path.join(guarded, 'assets');
    await mkdir(assets);
    await writeFile(path.join(assets, 'data.txt'), 'Keep this data\n');
    await scanTargets(options);
    const desiredPath = path.join(vaultPath, 'devices', 'local.json');
    const desired = await readFile(desiredPath, 'utf8');
    const files = [path.join(writable, 'SKILL.md'), path.join(guarded, 'SKILL.md'),
      path.join(guarded, 'notes.md'), path.join(assets, 'data.txt')];
    const before = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    const restricted = restriction === 'assets' ? assets : path.dirname(guarded);
    await chmod(restricted, 0o555);
    try {
      await assert.rejects(uninstall(), (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /EACCES/);
        return true;
      });
      assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), before);
      assert.equal(await readFile(desiredPath, 'utf8'), desired);
      assert.equal(await readFile(path.join(targetPath, 'demo', 'SKILL.md'), 'utf8'), '# Vault demo\n');
    } finally {
      await chmod(restricted, 0o755);
    }

    await uninstall();

    for (const directory of [writable, guarded, path.join(targetPath, 'demo')]) {
      await assert.rejects(lstat(directory), { code: 'ENOENT' });
    }
    assert.deepEqual((await loadDevice(vaultPath, 'local')).installed, {});
    assert.equal(await readFile(path.join(vaultPath, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Vault demo\n');
  });
}

for (const settings of [
  { mode: 'symlink', pendingConflict: true, confirmed: true },
  { mode: 'copy', pendingConflict: true, confirmed: true },
  { mode: 'symlink', pendingConflict: true, confirmed: false },
  { mode: 'symlink', pendingConflict: false, confirmed: true },
  ...['symlink', 'copy'].flatMap((mode) => ['scanAlias', 'targetAlias'].flatMap((alias) => [
    { mode, [alias]: true, pendingConflict: true, confirmed: true },
    { mode, [alias]: true, pendingConflict: false, confirmed: true },
    { mode, [alias]: true, pendingConflict: true, confirmed: false },
  ])),
]) {
  test(`selected vault update confirms before applying a local replacement ${JSON.stringify(settings)}`, async (t) => {
    const { targetPath, vaultPath, options, uninstall: update } = await fixture(t, { ...settings, action: 'update' });
    const local = path.join(targetPath, 'demo');
    if (!settings.pendingConflict) {
      await uninstallSkill({ ...options, skillName: 'demo' });
      await applyLinks(options);
      await writeSkill(local, standaloneContent);
    }
    await scanTargets(options);
    const original = await readFile(path.join(local, 'SKILL.md'), 'utf8');
    const desiredPath = path.join(vaultPath, 'devices', 'local.json');
    const desired = await readFile(desiredPath, 'utf8');
    const beforeHead = await git(['rev-parse', 'HEAD'], vaultPath);

    const { stdout } = await update();

    if (!settings.confirmed) {
      assert.doesNotMatch(stdout, /Updated from vault/);
      assert.equal((await lstat(local)).isSymbolicLink(), false);
      assert.equal(await readFile(path.join(local, 'SKILL.md'), 'utf8'), original);
      assert.equal(await readFile(desiredPath, 'utf8'), desired);
      assert.deepEqual(await git(['rev-parse', 'HEAD'], vaultPath), beforeHead);
      assert.deepEqual(await git(['rev-parse', 'origin/main'], vaultPath), beforeHead);
      return;
    }
    assert.match(stdout, /Updated from vault: demo/);
    assert.deepEqual((await loadDevice(vaultPath, 'local')).installed, { demo: ['codex'] });
    assert.equal((await lstat(local)).isSymbolicLink(), settings.mode === 'symlink');
    assert.equal(await readFile(path.join(local, 'SKILL.md'), 'utf8'), '# Vault demo\n');
    if (settings.mode === 'copy') {
      assert.equal(JSON.parse(await readFile(path.join(local, '.skillsync-owned.json'), 'utf8')).skill, 'demo');
    }
    const backups = await gitPrivatePath(vaultPath, 'transactions', 'backups', 'local');
    const manifests = await Promise.all((await readdir(backups)).map(async (id) => (
      JSON.parse(await readFile(path.join(backups, id, 'manifest.json'), 'utf8'))
    )));
    const saved = manifests.flatMap((manifest) => manifest.entries).filter((entry) => entry.destination === local && entry.type === 'directory');
    const savedBodies = await Promise.all(saved.map((entry) => readFile(path.join(entry.stored, 'SKILL.md'), 'utf8')));
    assert.ok(savedBodies.includes(original));
  });
}

test('refreshing a selection restores assignments together for each distinct set of targets', async (t) => {
  const selected = ['demo', 'shared', 'last'];
  const { root, targetPath, vaultPath, options, uninstall: update } = await fixture(t, {
    action: 'update', selected, allowConfirmation: false,
  });
  const other = path.join(root, 'other');
  await addTarget({ ...options, name: 'claude', targetPath: other, autoImport: false });
  await writeSkill(path.join(vaultPath, 'skills', 'shared'), '# Shared\n');
  await writeSkill(path.join(vaultPath, 'skills', 'last'), '# Last\n');
  await rebuildRegistry(vaultPath);
  await installSkill({ ...options, skillName: 'shared', targets: ['codex', 'claude', 'global'] });
  await installSkill({ ...options, skillName: 'last', targets: ['codex'] });
  await applyLinks(options);
  await uninstallSkills({ ...options, skillNames: selected, targets: ['codex', 'claude'] });
  await scanTargets(options);
  const before = await loadDevice(vaultPath, 'local');

  const { stdout } = await update();
  assert.match(stdout, /Updated from vault: demo, shared, last\./);
  const after = await loadDevice(vaultPath, 'local');
  assert.equal(after.desired_generation, before.desired_generation + 2);
  assert.equal(after.applied_generation, after.desired_generation);
  assert.deepEqual(after.installed, { demo: ['codex'], shared: ['claude', 'codex'], last: ['codex'] });
  assert.deepEqual(after.global_installed, ['shared']);
  assert.deepEqual((await readdir(targetPath)).sort(), ['demo', 'last', 'shared']);
  assert.deepEqual(await readdir(other), ['shared']);
});

for (const mode of ['symlink', 'copy']) {
  test(`selected update retains an owned ${mode} projection whose assignment was removed`, async (t) => {
    const { targetPath, vaultPath, options, uninstall: update } = await fixture(t, { mode, scanAlias: true, action: 'update' });
    await uninstallSkill({ ...options, skillName: 'demo' });
    await scanTargets(options);

    await update();

    assert.deepEqual((await loadLocalDevice(vaultPath, 'local')).installed, { demo: ['codex'] });
    assert.equal(await readFile(path.join(targetPath, 'demo', 'SKILL.md'), 'utf8'), '# Vault demo\n');
    assert.equal((await lstat(path.join(targetPath, 'demo'))).isSymbolicLink(), mode === 'symlink');
  });

  for (const alias of ['scanAlias', 'targetAlias']) {
    test(`confirmed uninstall removes a standalone folder from an aliased ${mode} target with ${alias}`, async (t) => {
      const { targetPath, scanPath, vaultPath, options, uninstall } = await fixture(t, { mode, [alias]: true, pendingConflict: true });
      await scanTargets(options);

      const { stdout } = await uninstall();

      assert.match(stdout, /Removed demo from this device/);
      await assert.rejects(lstat(path.join(targetPath, 'demo')), { code: 'ENOENT' });
      assert.deepEqual((await loadLocalDevice(vaultPath, 'local')).installed, {});
      assert.equal(await readFile(path.join(vaultPath, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Vault demo\n');
      assert.equal((await lstat(alias === 'targetAlias' ? targetPath : scanPath)).isSymbolicLink(), true);
    });

    test(`selected ${mode} update with ${alias} preserves outside folders and leaf symlinks`, async (t) => {
      const { root, scanRoot, targetPath, vaultPath, options, uninstall: update } = await fixture(t, { mode, [alias]: true, scanParent: true, action: 'update' });
      await uninstallSkill({ ...options, skillName: 'demo' });
      await applyLinks(options);
      const outside = path.join(root, 'external', 'demo');
      const sibling = path.join(scanRoot, 'other', 'demo');
      await writeSkill(outside, '# External demo\n');
      await writeSkill(sibling, standaloneContent);
      const local = path.join(targetPath, 'demo');
      await symlink(outside, local, 'dir');
      await scanTargets(options);

      await update();

      assert.deepEqual((await loadLocalDevice(vaultPath, 'local')).installed, {});
      assert.equal((await lstat(local)).isSymbolicLink(), true);
      assert.equal(await readFile(path.join(outside, 'SKILL.md'), 'utf8'), '# External demo\n');
      assert.equal(await readFile(path.join(sibling, 'SKILL.md'), 'utf8'), '# Standalone demo\n');
    });
  }
}

for (const mode of ['symlink', 'copy']) {
  for (const settings of [
    { location: 'nested/demo', assigned: false, scanAlias: true },
    { location: 'nested/demo', assigned: true, targetAlias: true },
    { location: 'different-folder', assigned: false },
    { location: 'different-folder', assigned: true },
  ]) {
    test(`selected ${mode} update reports an unchanged nonmatching folder ${JSON.stringify(settings)}`, async (t) => {
      const { targetPath, vaultPath, options, uninstall: update } = await fixture(t, {
        ...settings, mode, action: 'update', allowConfirmation: false,
      });
      if (!settings.assigned) {
        await uninstallSkill({ ...options, skillName: 'demo' });
        await applyLinks(options);
      }
      const original = path.join(targetPath, settings.location);
      const content = '---\nname: demo\n---\n# Standalone instructions\n';
      await writeSkill(original, content);
      await writeFile(path.join(original, 'notes.txt'), 'Keep my notes\n');
      await scanTargets(options);
      await git(['add', '-A'], vaultPath);
      await git(['commit', '-m', 'standalone update fixture'], vaultPath);
      await git(['push'], vaultPath);
      const beforeHead = await git(['rev-parse', 'HEAD'], vaultPath);
      const desired = await readFile(path.join(vaultPath, 'devices/local.json'), 'utf8');

      const { stdout } = await update();

      assert.match(stdout, /Skipped .*vault updates use/);
      assert.ok(stdout.includes(original));
      assert.equal(await readFile(path.join(original, 'SKILL.md'), 'utf8'), content);
      assert.equal(await readFile(path.join(original, 'notes.txt'), 'utf8'), 'Keep my notes\n');
      assert.equal((await lstat(original)).isSymbolicLink(), false);
      assert.equal(await readFile(path.join(vaultPath, 'devices/local.json'), 'utf8'), desired);
      if (settings.assigned) {
        assert.match(stdout, /Updated from vault: demo/);
        assert.equal(await readFile(path.join(targetPath, 'demo/SKILL.md'), 'utf8'), '# Vault demo\n');
      } else {
        assert.doesNotMatch(stdout, /Updated from vault/);
        await assert.rejects(lstat(path.join(targetPath, 'demo')), { code: 'ENOENT' });
        assert.deepEqual(await git(['rev-parse', 'HEAD'], vaultPath), beforeHead);
        assert.deepEqual(await git(['rev-parse', 'origin/main'], vaultPath), beforeHead);
      }
      const backupRoot = await gitPrivatePath(vaultPath, 'transactions', 'backups', 'local');
      for (const id of await readdir(backupRoot)) {
        const manifest = JSON.parse(await readFile(path.join(backupRoot, id, 'manifest.json'), 'utf8'));
        assert.equal(manifest.entries.some((entry) => entry.destination === original), false);
      }
    });
  }

  test(`selected ${mode} update confirms only a matching root folder beside a nested standalone`, async (t) => {
    const { targetPath, vaultPath, options, uninstall: update } = await fixture(t, {
      mode, pendingConflict: true, action: 'update',
    });
    const nested = path.join(targetPath, 'nested/demo');
    await writeSkill(nested, '---\nname: demo\n---\n# Nested instructions\n');
    await scanTargets(options);

    const { stdout } = await update();

    assert.ok(stdout.includes(nested));
    assert.match(stdout, /Updated from vault: demo/);
    assert.equal(await readFile(path.join(nested, 'SKILL.md'), 'utf8'), '---\nname: demo\n---\n# Nested instructions\n');
    assert.equal(await readFile(path.join(targetPath, 'demo/SKILL.md'), 'utf8'), '# Vault demo\n');
    assert.equal((await lstat(path.join(targetPath, 'demo'))).isSymbolicLink(), mode === 'symlink');
    assert.deepEqual((await loadLocalDevice(vaultPath, 'local')).installed, { demo: ['codex'] });
  });
}

test('a folder named without ASCII letters keeps one name through add, scan and uninstall', async (t) => {
  const root = await tempDir(t, 'skillsync-unicode-name-');
  const home = path.join(root, 'home');
  const vaultPath = path.join(root, 'vault');
  const remote = path.join(root, 'remote.git');
  const targetPath = path.join(root, 'target');
  const body = '---\nname: 翻译\n---\n# Translate\n';
  const skillPath = await writeSkill(path.join(targetPath, '翻译'), body);
  await git(['init', '--bare', remote]);
  await git(['init', '-b', 'main', vaultPath]);
  await rebuildRegistry(vaultPath);
  await addTarget({ vaultPath, deviceId: 'local', name: 'codex', targetPath, autoImport: false });
  await publishGitVault(vaultPath, remote, 'seed fixture');
  await writeCliConfig(home, vaultPath, 'local');
  const preload = await writePromptPreload(root, `let menus = 0;
export async function select({message}) {
  if (message === 'SkillSync') return menus++ === 0 ? 'installed' : 'quit';
  if (message === 'Manage 1 selected skill') return 'uninstall';
  throw Error('Unexpected select: ' + message);
}
export async function checkbox({message}) {
  if (message.startsWith('Local skills on ')) return ['翻译'];
  throw Error('Unexpected checkbox: ' + message);
}
export async function confirm({message}) {
  if (message !== 'Uninstall 翻译 from this device?') throw Error('Unexpected confirmation: ' + message);
  return true;
}
export async function input() { throw Error('Unexpected input'); }
`);
  const cli = (...args) => runCli(home, args, { timeout: 15000 });

  await cli('add', skillPath, '--no-install');
  await cli('sync');
  const { stdout: scan } = await cli('scan', '--json');
  assert.deepEqual(JSON.parse(scan).skills.map(({ name, in_vault: inVault }) => ({ name, inVault })), [{ name: '翻译', inVault: true }]);
  const { stdout } = await runCli(home, [], { nodeArgs: ['--import', preload], timeout: 15000 });

  assert.match(stdout, /Removed 翻译 from this device/);
  await assert.rejects(lstat(skillPath), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(vaultPath, 'skills', '翻译', 'SKILL.md'), 'utf8'), body);
});
