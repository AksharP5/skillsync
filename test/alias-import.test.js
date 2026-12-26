import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { cliEnv, runCli } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { writeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { saveConfig } from '../src/core/config.js';
import { addTarget, applyLinks, installSkill, loadDevice, scanTargets } from '../src/core/device.js';
import { git, gitPrivatePath } from '../src/core/git.js';
import { addSkillToVault, ensureVault, loadRegistry } from '../src/core/registry.js';

async function fixture(t, { alias = true, mode = 'symlink' } = {}) {
  const root = await tempDir(t, 'skillsync-alias-import-');
  const vaultPath = path.join(root, 'vault');
  const remote = path.join(root, 'remote.git');
  const agentRoot = path.join(root, '.codex', 'skills');
  const targetPath = alias ? path.join(root, 'actual-skills') : agentRoot;
  const options = { vaultPath, deviceId: 'local' };
  const env = cliEnv(root);
  const fixtureGit = (args, cwd) => git(args, cwd, { env });
  await initGitVault(vaultPath, remote, fixtureGit);
  await ensureVault(vaultPath);
  await mkdir(targetPath, { recursive: true });
  if (alias) {
    await mkdir(path.dirname(agentRoot), { recursive: true });
    await symlink(targetPath, agentRoot, 'dir');
  }
  await addTarget({ ...options, name: 'codex', targetPath, mode, autoImport: false });
  await publishGitVault(vaultPath, remote, 'configured target', fixtureGit);
  await saveConfig({ version: 1, repoPath: vaultPath, deviceId: 'local' }, path.join(root, '.config', 'skillsync', 'config.json'));
  const cli = (args) => runCli(root, args, { cwd: root, env, timeout: 20000 });
  return { root, vaultPath, agentRoot, targetPath, options, cli };
}

for (const alias of [false, true]) {
  test(`add consolidates its configured target through ${alias ? 'a directory alias' : 'the direct path'}`, async (t) => {
    const { agentRoot, targetPath, options, cli } = await fixture(t, { alias });
    await writeSkill(path.join(targetPath, 'demo'), '# Demo\n');

    const { stdout } = await cli(['add', path.join(agentRoot, 'demo'), '--target', 'codex']);

    assert.match(stdout, /added to vault and linked locally/);
    assert.deepEqual((await loadDevice(options.vaultPath, options.deviceId)).installed, { demo: ['codex'] });
    assert.equal((await lstat(path.join(targetPath, 'demo'))).isSymbolicLink(), true);
    assert.equal(await realpath(path.join(targetPath, 'demo')), await realpath(path.join(options.vaultPath, 'skills', 'demo')));
  });
}

for (const mode of ['symlink', 'copy']) {
  test(`agent import consolidates an aliased ${mode} target and preserves a renamed owned projection`, async (t) => {
    const { root, vaultPath, targetPath, options, cli } = await fixture(t, { mode });
    const original = path.join(root, 'original');
    await writeSkill(original, '---\nname: original\n---\n# Original\n');
    await addSkillToVault({ vaultPath, sourcePath: original, name: 'renamed' });
    await installSkill({ ...options, skillName: 'renamed', targets: ['codex'] });
    await applyLinks(options);
    const renamed = path.join(targetPath, 'renamed');
    const ownership = mode === 'copy'
      ? await readFile(path.join(renamed, '.skillsync-owned.json'), 'utf8')
      : await readlink(renamed);
    await writeSkill(path.join(targetPath, 'demo'), '# Demo\n');

    const { stdout } = await cli(['import', 'codex']);

    assert.match(stdout, /demo: added to vault and linked locally/);
    assert.deepEqual((await loadDevice(vaultPath, options.deviceId)).installed, { renamed: ['codex'], demo: ['codex'] });
    assert.equal(await readFile(path.join(renamed, 'SKILL.md'), 'utf8'), '---\nname: original\n---\n# Original\n');
    assert.equal(mode === 'copy'
      ? await readFile(path.join(renamed, '.skillsync-owned.json'), 'utf8')
      : await readlink(renamed), ownership);
    const demo = path.join(targetPath, 'demo');
    assert.equal((await lstat(demo)).isSymbolicLink(), mode === 'symlink');
    if (mode === 'copy') {
      assert.equal(JSON.parse(await readFile(path.join(demo, '.skillsync-owned.json'), 'utf8')).skill, 'demo');
    }
  });
}

async function makePluginBundle(targetPath) {
  const bundle = path.join(targetPath, 'codex-plugin-github');
  await mkdir(path.join(bundle, '.codex-plugin'), { recursive: true });
  await writeFile(path.join(bundle, '.codex-plugin', 'plugin.json'), '{}\n');
  await writeSkill(path.join(bundle, 'skills', 'gh-fix-ci'), '---\nname: gh-fix-ci\n---\n');
}

test('agent import skips skills inside plugin bundles', async (t) => {
  const { targetPath, vaultPath, cli } = await fixture(t, { alias: false });
  await makePluginBundle(targetPath);
  await writeSkill(path.join(targetPath, 'demo'), '# Demo\n');

  const { stdout } = await cli(['import', 'codex']);

  assert.match(stdout, /demo: added to vault/);
  assert.doesNotMatch(stdout, /gh-fix-ci/);
  assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills), ['demo']);
});

test('local skill lists and scans do not offer plugin skills as local copies', async (t) => {
  const { root, targetPath, vaultPath, options, cli } = await fixture(t, { alias: false });
  await makePluginBundle(targetPath);
  await writeSkill(path.join(root, 'source', 'gh-fix-ci'), '---\nname: gh-fix-ci\n---\n');
  await addSkillToVault({ vaultPath, sourcePath: path.join(root, 'source', 'gh-fix-ci'), name: 'gh-fix-ci' });
  await scanTargets(options);

  const { stdout } = await cli(['list']);

  assert.match(stdout, /^○ gh-fix-ci$/m);
  assert.match((await cli(['scan'])).stdout, /^- gh-fix-ci \[codex, plugin, not offered\]$/m);
});

test('installed leaves out plugin skills recorded by sync and keeps standalone rows unchanged', async (t) => {
  const { targetPath, cli } = await fixture(t, { alias: false });
  await makePluginBundle(targetPath);
  await writeSkill(path.join(targetPath, 'demo'), '# Demo\n');
  await writeSkill(path.join(targetPath, 'group', 'beta'), '---\nname: beta\n---\n');

  await cli(['sync']);

  assert.equal((await cli(['installed'])).stdout, [
    'Local skills on local (applied generation 0):',
    '- beta  [local: codex | local only]',
    '- demo  [local: codex | local only]',
    '',
  ].join('\n'));
});

test('installed lists a legacy report whose target name matches an object property', async (t) => {
  const { vaultPath, targetPath, cli } = await fixture(t, { alias: false });
  await rm(await gitPrivatePath(vaultPath, 'local', 'devices', 'local.json'));
  await rm(path.join(vaultPath, 'state', 'local.json'));
  await writeFile(path.join(vaultPath, 'devices', 'local.json'), JSON.stringify({
    version: 1,
    device_id: 'local',
    targets: { toString: { path: targetPath, mode: 'symlink' } },
    detected: { toString: [{ name: 'notes', path: 'notes', in_vault: false }] },
    installed: {},
  }));

  assert.equal((await cli(['installed'])).stdout, [
    'Local skills on local (applied generation 0):',
    '- notes  [local: toString | local only]',
    '',
  ].join('\n'));
});

for (const missing of ['leaf', 'root']) {
  test(`add installs an external source when the target ${missing} is missing`, async (t) => {
    const { root, targetPath, options, cli } = await fixture(t);
    if (missing === 'root') await rm(targetPath, { recursive: true });
    const source = path.join(root, 'source', 'demo');
    await writeSkill(source, '# Demo\n');

    await cli(['add', source, '--target', 'codex']);

    assert.deepEqual((await loadDevice(options.vaultPath, options.deviceId)).installed, { demo: ['codex'] });
    assert.equal((await lstat(path.join(targetPath, 'demo'))).isSymbolicLink(), true);
    assert.equal(await readFile(path.join(source, 'SKILL.md'), 'utf8'), '# Demo\n');
  });
}

test('add does not authorize replacing an unmanaged target symlink to an external source', async (t) => {
  const { root, targetPath, cli } = await fixture(t);
  const source = path.join(root, 'source', 'demo');
  await writeSkill(source, '# Demo\n');
  const destination = path.join(targetPath, 'demo');
  await symlink(source, destination, 'dir');

  await assert.rejects(cli(['add', source, '--target', 'codex']), /Refusing to overwrite unmanaged target path/);

  assert.equal(await readlink(destination), source);
  assert.equal(await readFile(path.join(source, 'SKILL.md'), 'utf8'), '# Demo\n');
});

test('an import with one broken skill changes nothing', async (t) => {
  const { root, targetPath, vaultPath, options, cli } = await fixture(t, { alias: false });
  for (const name of ['alpha', 'bravo']) await writeSkill(path.join(targetPath, name), `# ${name}\n`);
  await symlink(root, path.join(targetPath, 'bravo', 'link'));

  await assert.rejects(cli(['import', 'codex']), (error) => (
    /Symlinks are not allowed: link/.test(error.stderr) && !/alpha/.test(error.stdout)
  ));
  assert.deepEqual((await loadDevice(vaultPath, options.deviceId)).installed, {});
  assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills), []);
  assert.equal((await lstat(path.join(targetPath, 'alpha'))).isDirectory(), true);
});

for (const name of ['taken', 'alpha']) {
  test(`import leaves every skill alone when a rename conflicts with ${name === 'taken' ? 'a vault skill' : 'another selected skill'}`, async (t) => {
    const { root, vaultPath, targetPath, options, cli } = await fixture(t);
    for (const skill of ['bravo', 'taken']) {
      const sourcePath = await writeSkill(path.join(root, 'source', skill), `# Vault ${skill}\n`);
      await addSkillToVault({ vaultPath, sourcePath });
    }
    await cli(['sync']);
    for (const skill of ['alpha', 'bravo']) await writeSkill(path.join(targetPath, skill), `# Local ${skill}\n`);
    const head = await git(['rev-parse', 'HEAD'], vaultPath);

    await assert.rejects(cli(['import', 'codex', '--conflict', 'rename', '--as', name]),
      new RegExp(`Skill already exists in vault with different content: ${name}`));

    assert.deepEqual((await loadDevice(vaultPath, options.deviceId)).installed, {});
    assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills).sort(), ['bravo', 'taken']);
    assert.equal((await git(['status', '--porcelain'], vaultPath)).stdout, '');
    assert.deepEqual(await git(['rev-parse', 'HEAD'], vaultPath), head);
    assert.equal((await lstat(path.join(targetPath, 'alpha'))).isDirectory(), true);
  });
}

test('adding a skill again publishes files its author committed despite an ignore rule', async (t) => {
  const { root, vaultPath, cli } = await fixture(t);
  const source = await writeSkill(path.join(root, 'legacy'), '# Legacy\n');
  await writeFile(path.join(source, '.gitignore'), 'asset.txt\n');
  await writeFile(path.join(source, 'asset.txt'), 'asset\n');
  await cli(['add', source, '--no-install']);
  await git(['init', '--quiet', source]);
  await git(['add', '--force', '.'], source);

  assert.match((await cli(['add', source, '--no-install'])).stdout, /legacy: already identical in vault/);
  assert.equal((await git(['show', 'origin/main:skills/legacy/asset.txt'], vaultPath)).stdout, 'asset\n');
});
