import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, readFile, readdir, readlink, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { cliEnv, cliPath, runCli, writeCliConfig } from '../test-support/cli.js';
import { seedReadmeVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { writeNamedSkill, writeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, applyLinks, installSkill, loadDevice } from '../src/core/device.js';
import { git, run } from '../src/core/git.js';
import { addSkillToVault, loadRegistry, rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';

function makeSkill(root, name, body) {
  return writeNamedSkill(path.join(root, name), name, `${body}\n`);
}

async function commitFixture(repo) {
  await git(['init', repo]);
  // Git on macOS would otherwise commit decomposed file names in composed form.
  await git(['config', 'core.precomposeunicode', 'false'], repo);
  await git(['add', '.'], repo);
  await git(['commit', '-m', 'fixture'], repo);
  await git(['branch', '-M', 'main'], repo);
}

async function gitHeads(home, vault) {
  return [
    (await git(['rev-parse', 'HEAD'], vault)).stdout,
    (await git(['rev-parse', 'main'], path.join(home, 'vault.git'))).stdout,
  ];
}

async function fixture(t) {
  const home = await tempDir(t, 'skillsync-import-test-');
  const vault = path.join(home, 'vault');
  const remote = path.join(home, 'vault.git');
  await seedReadmeVault(vault, remote, 'fixture');
  await writeCliConfig(home, vault, 'test-device');
  return {
    home,
    vault,
    cli: (args, env = {}) => runCli(home, args, {
      cwd: home,
      env: cliEnv(home, env),
    }),
  };
}

async function managedImportFixture(t, { mode = 'copy', alias = false } = {}) {
  const context = await fixture(t);
  const { home, vault } = context;
  const target = path.join(home, '.codex', 'skills');
  const targetPath = alias ? path.join(home, 'actual-skills') : target;
  await mkdir(targetPath, { recursive: true });
  if (alias) {
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(targetPath, target, 'dir');
  }
  const options = { vaultPath: vault, deviceId: 'test-device' };
  const sourcePath = await makeSkill(home, alias ? 'original' : 'a-managed', '# Managed');
  await addSkillToVault({ vaultPath: vault, sourcePath, name: 'a-managed' });
  await addTarget({
    ...options, name: 'codex', targetPath, mode, autoImport: false,
    scanPath: alias ? path.dirname(target) : undefined,
  });
  await installSkill({ ...options, skillName: 'a-managed', targets: ['codex'] });
  await applyLinks(options);
  return { ...context, target, managed: path.join(target, 'a-managed') };
}

test('adding the canonical skill back to its vault preserves every file and the registry', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const skill = await makeSkill(home, 'shared', '# Original');
  await writeFile(path.join(skill, 'notes.txt'), 'Keep these notes');
  await cli(['add', skill]);
  const vaultSkills = path.join(vault, 'skills');
  const alias = path.join(home, 'skills-link');
  await symlink(vaultSkills, alias, 'dir');
  const registry = await readFile(path.join(vault, 'registry.json'), 'utf8');

  for (const directory of [vaultSkills, alias]) {
    const { stdout } = await cli(['add', path.join(directory, 'shared')]);
    assert.match(stdout, /shared: already identical in vault/);
    assert.equal(await readFile(path.join(vaultSkills, 'shared', 'SKILL.md'), 'utf8'), '---\nname: shared\n---\n# Original\n');
    assert.equal(await readFile(path.join(vaultSkills, 'shared', 'notes.txt'), 'utf8'), 'Keep these notes');
    assert.equal(await readFile(path.join(vault, 'registry.json'), 'utf8'), registry);
  }
});

test('Hermes import uses each declared skill name and falls back to the folder name', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const skills = [
    ['alternate-folder', 'declared', '---\nname: declared\n---\n# First\n'],
    ['category/matching', 'matching', '---\nname: matching\n---\n# Second\n'],
    ['category/unnamed', 'unnamed', '# Third\n'],
  ];
  for (const [relative, , contents] of skills) {
    const folder = path.join(home, '.hermes', 'skills', relative);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'SKILL.md'), contents);
  }

  await cli(['import', 'hermes']);

  const registry = JSON.parse(await readFile(path.join(vault, 'registry.json'), 'utf8'));
  assert.deepEqual(Object.keys(registry.skills).sort(), ['declared', 'matching', 'unnamed']);
  for (const [, name, contents] of skills) {
    assert.equal(await readFile(path.join(vault, 'skills', name, 'SKILL.md'), 'utf8'), contents);
  }
});

test('a large import can check the last skill under a low open-file limit', {
  skip: process.platform === 'win32',
}, async (t) => {
  const { home, vault } = await fixture(t);
  const targetPath = path.join(home, '.codex', 'skills');
  await addTarget({ vaultPath: vault, deviceId: 'test-device', name: 'codex', targetPath, autoImport: false });
  for (let i = 0; i < 80; i++) await makeSkill(targetPath, `demo-${i}`, '# Example');
  await makeSkill(targetPath, 'z-last', `ghp_${'a'.repeat(25)}`);

  await assert.rejects(run('sh', [
    '-c', 'ulimit -n 64 && exec "$@"', 'sh', process.execPath, cliPath, 'import', 'codex',
  ], { cwd: home, env: cliEnv(home) }), /Possible GitHub token/);
  assert.deepEqual(await readdir(path.join(vault, 'skills')), []);
});

for (const blocked of ['a-restricted', 'z-container/restricted']) {
  test(`agent import stops before copying any skills when ${blocked} is unreadable`, {
    skip: !process.getuid || process.getuid() === 0,
  }, async (t) => {
    const { home, vault, cli } = await fixture(t);
    const source = path.join(home, '.codex', 'skills');
    await makeSkill(source, 'readable', '# Readable');
    const restricted = path.join(source, blocked);
    await makeSkill(restricted, 'hidden', '# Hidden');
    await chmod(restricted, 0o111);
    try {
      await assert.rejects(cli(['import', 'codex']), (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /EACCES/);
        assert.ok(error.stderr.includes(restricted));
        assert.doesNotMatch(error.stdout, /added to vault/);
        return true;
      });
    } finally {
      await chmod(restricted, 0o700);
    }
    assert.deepEqual(await readdir(path.join(vault, 'skills')), []);
    assert.equal(await readFile(path.join(source, 'readable', 'SKILL.md'), 'utf8'),
      '---\nname: readable\n---\n# Readable\n');
    assert.equal(await readFile(path.join(restricted, 'hidden', 'SKILL.md'), 'utf8'),
      '---\nname: hidden\n---\n# Hidden\n');
  });
}

for (const mode of ['copy', 'symlink']) {
  test(`agent import skips owned ${mode} projections and imports new standalone skills`, async (t) => {
    const { home, vault, target, managed, cli } = await managedImportFixture(t, { mode });
    const original = await readFile(path.join(managed, 'SKILL.md'), 'utf8');
    const projection = mode === 'copy'
      ? await readFile(path.join(managed, '.skillsync-owned.json'), 'utf8')
      : await readlink(managed);
    await makeSkill(target, 'z-new', '# New standalone skill');

    const { stdout } = await cli(['import', 'codex']);

    assert.equal(stdout, 'z-new: added to vault and linked locally\n');
    assert.deepEqual(await readdir(path.join(vault, 'skills')), ['a-managed', 'z-new']);
    assert.deepEqual((await loadDevice(vault, 'test-device')).installed, {
      'a-managed': ['codex'], 'z-new': ['codex'],
    });
    assert.equal(await readFile(path.join(managed, 'SKILL.md'), 'utf8'), original);
    assert.equal(mode === 'copy'
      ? await readFile(path.join(managed, '.skillsync-owned.json'), 'utf8')
      : await readlink(managed), projection);
    assert.equal(await readFile(path.join(vault, 'skills', 'z-new', 'SKILL.md'), 'utf8'),
      '---\nname: z-new\n---\n# New standalone skill\n');

    const before = await git(['rev-parse', 'HEAD'], vault);
    const repeated = await cli(['import', 'codex']);
    assert.equal(repeated.stdout, 'No unmanaged Codex skills found under ~/.codex/skills\n');
    assert.deepEqual(await git(['rev-parse', 'HEAD'], vault), before);
    assert.equal((await lstat(path.join(home, '.codex', 'skills', 'z-new'))).isSymbolicLink(), mode === 'symlink');
  });
}

test('interactive import omits renamed owned copies through a target directory alias', async (t) => {
  const { home, vault, target, managed, cli } = await managedImportFixture(t, { alias: true });
  const marker = await readFile(path.join(managed, '.skillsync-owned.json'), 'utf8');
  await makeSkill(target, 'z-new', '# New standalone skill');
  const preload = await writePromptPreload(home, `import assert from 'node:assert/strict';
export async function checkbox({choices}) {
  assert.deepEqual(choices.map(({value}) => value.name), ['z-new']);
  return choices.map(({value}) => value);
}
export async function confirm() { throw Error('Unexpected confirm'); }
export async function input() { throw Error('Unexpected input'); }
export async function select() { throw Error('Unexpected select'); }
`);

  await cli(['import', 'codex'], { NODE_OPTIONS: `--import=${preload}` });

  assert.deepEqual(await readdir(path.join(vault, 'skills')), ['a-managed', 'z-new']);
  assert.equal(await readFile(path.join(managed, '.skillsync-owned.json'), 'utf8'), marker);
  assert.match(await readFile(path.join(managed, 'SKILL.md'), 'utf8'), /name: original/);
});

test('Hermes import distinguishes an owned copy from the same folder name in a different category', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const root = path.join(home, '.hermes', 'skills');
  const managed = path.join(root, 'managed');
  const options = { vaultPath: vault, deviceId: 'test-device' };
  const sourcePath = await makeSkill(home, 'demo', '# Managed');
  await addSkillToVault({ vaultPath: vault, sourcePath });
  await addTarget({ ...options, name: 'other', targetPath: managed, mode: 'copy', autoImport: false });
  await installSkill({ ...options, skillName: 'demo', targets: ['other'] });
  await applyLinks(options);
  await makeSkill(path.join(root, 'personal'), 'demo', '# Personal');
  const preload = await writePromptPreload(home, `
export async function checkbox({ choices }) {
  console.log(choices.map(({ value }) => value.relative).join(', '));
  return [];
}
`);

  const { stdout } = await cli(['import', 'hermes'], { NODE_OPTIONS: `--import=${preload}` });
  assert.equal(stdout, 'personal/demo\n');
});

for (const kind of ['foreign', 'mismatched', 'malformed', 'symlinked', 'outside-target']) {
  test(`agent import rejects an unmanaged skill with a ${kind} ownership marker`, async (t) => {
    const { home, vault, cli } = await fixture(t);
    const target = path.join(home, '.codex', 'skills');
    const source = await makeSkill(target, 'example', '# Standalone');
    await addTarget({
      vaultPath: vault, deviceId: 'test-device', name: 'codex',
      targetPath: kind === 'outside-target' ? path.join(home, 'other-target') : target,
      mode: 'copy', autoImport: false,
    });
    const marker = JSON.stringify({
      skill: kind === 'mismatched' ? 'another-skill' : 'example',
      vault: kind === 'foreign' ? path.join(home, 'another-vault') : vault,
    });
    const markerPath = path.join(source, '.skillsync-owned.json');
    if (kind === 'symlinked') {
      const external = path.join(home, 'marker.json');
      await writeFile(external, marker);
      await symlink(external, markerPath);
    } else {
      await writeFile(markerPath, kind === 'malformed' ? '{' : marker);
    }

    await assert.rejects(cli(['import', 'codex']), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, kind === 'symlinked' ? /Symlinks are not allowed/ : /Reserved file name/);
      return true;
    });
    assert.deepEqual(await readdir(path.join(vault, 'skills')), []);
    assert.equal(await readFile(markerPath, 'utf8'), kind === 'malformed' ? '{' : marker);
    assert.equal(await readFile(path.join(source, 'SKILL.md'), 'utf8'),
      '---\nname: example\n---\n# Standalone\n');
  });
}

test('OpenCode import uses the configured XDG directory instead of the default folder', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const configHome = path.join(home, 'custom config');
  await makeSkill(path.join(configHome, 'opencode', 'skills'), 'example', '# Configured source');
  const defaultSource = await makeSkill(path.join(home, '.config', 'opencode', 'skills'),
    'example', '# Default source');

  await cli(['import', 'opencode'], { XDG_CONFIG_HOME: configHome });

  assert.equal(await readFile(path.join(vault, 'skills', 'example', 'SKILL.md'), 'utf8'),
    '---\nname: example\n---\n# Configured source\n');
  assert.equal(await readFile(path.join(defaultSource, 'SKILL.md'), 'utf8'),
    '---\nname: example\n---\n# Default source\n');
});

for (const localExists of [true, false]) {
  test(`add uses ${localExists ? 'an existing relative local folder' : 'GitHub shorthand when no local folder exists'}`, async (t) => {
    const { home, vault, cli } = await fixture(t);
    const remoteSource = await makeSkill(path.join(home, 'remote'), 'example', '# Remote');
    await commitFixture(remoteSource);
    if (localExists) await makeSkill(path.join(home, 'skills'), 'example', '# Local');

    await cli(['add', 'skills/example'], {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${remoteSource}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/skills/example.git',
    });

    assert.equal(
      await readFile(path.join(vault, 'skills', 'example', 'SKILL.md'), 'utf8'),
      `---\nname: example\n---\n# ${localExists ? 'Local' : 'Remote'}\n`,
    );
  });
}

test('Esc cancels local and Git adds while confirming no targets saves to the vault', async (t) => {
  const { home, vault } = await fixture(t);
  await addTarget({ vaultPath: vault, deviceId: 'test-device', name: 'codex', targetPath: path.join(home, 'target') });
  const local = await makeSkill(home, 'local', '# Local');
  const remote = await makeSkill(home, 'remote', '# Remote');
  await commitFixture(remote);
  const saved = await makeSkill(home, 'saved', '# Saved');
  const preload = await writePromptPreload(home, `
const sources = ${JSON.stringify([local, 'example/remote', saved])};
export async function select() { return sources.length ? 'add' : 'quit'; }
export async function input() { return sources.shift(); }
export async function confirm() { return true; }
export async function checkbox() {
  if (sources.length) throw Object.assign(Error('cancelled'), { name: 'CancelPromptError' });
  return [];
}
`);
  await runCli(home, [], {
    nodeArgs: ['--import', preload],
    env: cliEnv(home, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${remote}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/example/remote.git',
    }),
  });
  assert.deepEqual(await readdir(path.join(vault, 'skills')), ['saved']);
  assert.deepEqual((await loadDevice(vault, 'test-device')).installed, {});
});

test('remote root skills without frontmatter keep the repository name across repeated imports and URL forms', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const source = path.join(home, 'remote');
  await mkdir(source);
  await writeFile(path.join(source, 'SKILL.md'), '# Root skill\n');
  await commitFixture(source);

  for (const [input, cloneUrl] of [
    ['example/repo-name', 'https://github.com/example/repo-name.git'],
    ['https://example.invalid/example/repo-name.git', 'https://example.invalid/example/repo-name.git'],
    ['git@example.invalid:example/repo-name.git', 'git@example.invalid:example/repo-name.git'],
    ['git@example.invalid:repo-name.git', 'git@example.invalid:repo-name.git'],
    ['ssh://git@example.invalid/example/repo-name.git', 'ssh://git@example.invalid/example/repo-name.git'],
  ]) {
    await cli(['add', input], {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
      GIT_CONFIG_VALUE_0: cloneUrl,
    });
    assert.deepEqual(await readdir(path.join(vault, 'skills')), ['repo-name']);
  }
});

test('add imports the requested branch when a GitHub shorthand ref contains a hash', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const source = await makeSkill(home, 'remote', '# Selected');
  await commitFixture(source);
  await git(['branch', 'fix#42'], source);
  await writeFile(path.join(source, 'SKILL.md'), '# Default branch\n');
  await git(['commit', '-am', 'change main'], source);
  await cli(['add', 'team/remote#fix#42', '--no-install'], {
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/team/remote.git',
  });
  assert.match(await readFile(path.join(vault, 'skills/remote/SKILL.md'), 'utf8'), /# Selected/);
});

test('remote --name overrides the selected skill name and rejects multiple skills before importing', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const source = path.join(home, 'remote');
  await makeSkill(source, 'first', '# First');
  await makeSkill(source, 'second', '# Second');
  await commitFixture(source);
  const env = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/example/multiple.git',
  };

  await assert.rejects(
    () => cli(['add', 'example/multiple', '--name', 'renamed'], env),
    /--name requires exactly one selected skill/,
  );
  const { stdout } = await cli(['add', 'example/multiple', '--list'], env);
  assert.match(stdout, /Found 2 skills/);
  assert.match(stdout, /- first \(first\)\n- second \(second\)/);
  await assert.rejects(lstat(path.join(vault, 'skills')), { code: 'ENOENT' });

  await cli(['add', 'example/multiple', '--skill', 'second', '--name', 'renamed'], env);
  assert.deepEqual(await readdir(path.join(vault, 'skills')), ['renamed']);
  assert.equal(await readFile(path.join(vault, 'skills', 'renamed', 'SKILL.md'), 'utf8'),
    '---\nname: second\n---\n# Second\n');
});

test('a decomposed folder name in a Git source is listed but not added, and the other skills still are', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const source = path.join(home, 'remote');
  const hangul = '한글'.normalize('NFD');
  await writeSkill(path.join(source, hangul), '# Hangul\n');
  await makeSkill(source, 'good', '# Good');
  await commitFixture(source);
  const { stdout: tree } = await git(['ls-tree', '-r', '-z', '--name-only', 'HEAD'], source);
  assert.ok(tree.split('\0').includes(`${hangul}/SKILL.md`), 'the commit must keep the decomposed spelling');
  const env = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/example/mixed.git',
  };

  const { stdout: listed } = await cli(['add', 'example/mixed', '--list'], env);
  assert.ok(listed.includes(`- ${hangul} (${hangul})`), listed);
  await assert.rejects(cli(['add', 'example/mixed', '--skill', 'good', '--name', hangul, '--no-install'], env),
    /--name .* is in decomposed Unicode/);
  const { stdout } = await cli(['add', 'example/mixed', '--no-install'], env);

  assert.ok(stdout.includes(`- ${hangul}: skipped because its name is in decomposed Unicode`), stdout);
  assert.deepEqual(await readdir(path.join(vault, 'skills')), ['good']);
});

test('remote --name overrides a single root skill name', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const source = await makeSkill(home, 'original', '# Root');
  await commitFixture(source);

  await cli(['add', 'example/original', '--name', 'renamed'], {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/example/original.git',
  });

  assert.deepEqual(await readdir(path.join(vault, 'skills')), ['renamed']);
});

test('renaming an add conflict honors target and global assignments while preserving the original source', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const target = path.join(home, '.codex', 'skills');
  const source = await makeSkill(target, 'shared', '# Local');
  const original = await makeSkill(path.join(vault, 'skills'), 'shared', '# Vault');
  await rebuildRegistry(vault);
  await addTarget({
    vaultPath: vault,
    deviceId: 'test-device',
    name: 'codex',
    targetPath: target,
    autoImport: false,
  });

  await cli(['add', source, '--conflict', 'rename', '--as', 'shared-local', '--target', 'codex', '--global']);

  const device = await loadDevice(vault, 'test-device');
  assert.deepEqual(device.installed['shared-local'], ['codex']);
  assert.deepEqual(device.global_installed, ['shared-local']);
  assert.equal(
    await realpath(path.join(target, 'shared-local')),
    await realpath(path.join(vault, 'skills', 'shared-local')),
  );
  assert.equal((await lstat(source)).isDirectory(), true);
  assert.equal(await readFile(path.join(source, 'SKILL.md'), 'utf8'), '---\nname: shared\n---\n# Local\n');
  assert.equal(await readFile(path.join(original, 'SKILL.md'), 'utf8'), '---\nname: shared\n---\n# Vault\n');
});

test('skipping a local add leaves an edited copy alone without publishing', async (t) => {
  const { home, vault, managed, cli } = await managedImportFixture(t);
  await cli(['sync']);
  const heads = await gitHeads(home, vault);
  const copy = path.join(managed, 'SKILL.md');
  await writeFile(copy, '# Local edit\n');
  const source = await makeSkill(path.join(home, 'incoming'), 'a-managed', '# Incoming');

  const { stdout } = await cli(['add', source, '--target', 'codex', '--conflict', 'skip']);

  assert.match(stdout, /a-managed: skipped because vault version differs/);
  assert.equal(await readFile(copy, 'utf8'), '# Local edit\n');
  assert.deepEqual(await gitHeads(home, vault), heads);
});

test('import links and publishes earlier skills when a skipped conflict has an edited copy', async (t) => {
  const { home, vault, managed, cli } = await managedImportFixture(t);
  const targetPath = path.join(home, '.hermes', 'skills');
  await addTarget({ vaultPath: vault, deviceId: 'test-device', name: 'hermes', targetPath, autoImport: false });
  await cli(['sync']);
  const copy = path.join(managed, 'SKILL.md');
  await writeFile(copy, '# Local edit\n');
  const first = await makeSkill(targetPath, '01-first', '# First');
  const skipped = await makeSkill(targetPath, 'a-managed', '# Incoming');

  await assert.rejects(cli(['import', 'hermes', '--conflict', 'skip']), {
    code: 1,
    stderr: /Skipped: Managed copy has local changes: .*a-managed/,
    stdout: /01-first: added to vault and linked locally\na-managed: skipped because vault version differs/,
  });
  assert.equal(await realpath(first), await realpath(path.join(vault, 'skills', '01-first')));
  assert.equal(await readFile(copy, 'utf8'), '# Local edit\n');
  assert.match(await readFile(path.join(skipped, 'SKILL.md'), 'utf8'), /# Incoming/);
  assert.match(await readFile(path.join(vault, 'skills', 'a-managed', 'SKILL.md'), 'utf8'), /# Managed/);
  const remote = path.join(home, 'vault.git');
  assert.match((await git(['show', 'main:skills/01-first/SKILL.md'], remote)).stdout, /# First/);
  assert.equal((await git(['status', '--porcelain'], vault)).stdout, '');
});

test('interactive import asks once before copying the first skill and keeps the renamed source', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const targetPath = path.join(home, '.codex', 'skills');
  await addTarget({ vaultPath: vault, deviceId: 'test-device', name: 'codex', targetPath, autoImport: false });
  await makeSkill(path.join(vault, 'skills'), 'bravo', '# Vault');
  await rebuildRegistry(vault);
  await makeSkill(targetPath, 'alpha', '# First');
  const original = await makeSkill(targetPath, 'bravo', '# Local');
  const preload = await writePromptPreload(home, `
import { existsSync } from 'node:fs';
export async function checkbox({ choices }) { return choices.map(({ value }) => value); }
let asked = false;
export async function select() {
  if (asked || existsSync(${JSON.stringify(path.join(vault, 'skills', 'alpha'))})) throw Error('Late or repeated conflict prompt');
  asked = true;
  return 'rename';
}
export async function input() { return 'bravo-local'; }
`);

  const { stdout } = await cli(['import', 'codex'], { NODE_OPTIONS: `--import=${preload}` });

  assert.match(stdout, /bravo-local: saved under a different vault name/);
  assert.deepEqual((await loadDevice(vault, 'test-device')).installed, { alpha: ['codex'], 'bravo-local': ['codex'] });
  assert.equal((await lstat(original)).isDirectory(), true);
  assert.match(await readFile(path.join(targetPath, 'bravo-local', 'SKILL.md'), 'utf8'), /# Local/);
  assert.match(await readFile(path.join(vault, 'skills', 'bravo', 'SKILL.md'), 'utf8'), /# Vault/);
});

test('remote add resolves all conflicts before copying or assigning any skills', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const target = path.join(home, '.codex', 'skills');
  await addTarget({ vaultPath: vault, deviceId: 'test-device', name: 'codex', targetPath: target, autoImport: false });
  await makeSkill(path.join(vault, 'skills'), 'differs', '# Vault');
  await makeSkill(path.join(vault, 'skills'), 'same', '# Same');
  await rebuildRegistry(vault);
  const source = path.join(home, 'remote');
  for (const [name, body] of [['alpha', '# Alpha'], ['differs', '# Remote'], ['same', '# Same'], ['zeta', '# Zeta']]) {
    await makeSkill(source, name, body);
  }
  await commitFixture(source);
  const env = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/example/mixed.git',
  };
  const heads = await gitHeads(home, vault);

  await assert.rejects(
    () => cli(['add', 'example/mixed', '--target', 'codex', '--conflict', 'rename'], env),
    /--conflict rename requires --as <new-name> for differs/,
  );
  assert.deepEqual((await loadDevice(vault, 'test-device')).installed, {});
  assert.deepEqual((await readdir(path.join(vault, 'skills'))).sort(), ['differs', 'same']);
  assert.deepEqual(await gitHeads(home, vault), heads);

  const { stdout } = await cli(['add', 'example/mixed', '--target', 'codex'], env);
  assert.match(stdout, /- alpha: added to vault\n- differs: skipped because vault version differs\n- same: already identical in vault\n- zeta: added to vault\n/);
  assert.deepEqual((await loadDevice(vault, 'test-device')).installed, {
    alpha: ['codex'], same: ['codex'], zeta: ['codex'],
  });
  assert.deepEqual((await readdir(target)).sort(), ['alpha', 'same', 'zeta']);
});

test('remote add --conflict use-vault registers and assigns a vault copy missing from the registry', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const target = path.join(home, '.codex', 'skills');
  await addTarget({ vaultPath: vault, deviceId: 'test-device', name: 'codex', targetPath: target, autoImport: false });
  await makeSkill(path.join(vault, 'skills'), 'kept', '# Vault');
  const source = path.join(home, 'remote');
  await makeSkill(source, 'kept', '# Remote');
  await commitFixture(source);

  const { stdout } = await cli(['add', 'example/kept', '--target', 'codex', '--conflict', 'use-vault'], {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/example/kept.git',
  });

  assert.match(stdout, /- kept: kept vault version\n/);
  assert.equal(Object.hasOwn((await loadRegistry(vault)).skills, 'kept'), true);
  assert.deepEqual((await loadDevice(vault, 'test-device')).installed, { kept: ['codex'] });
  assert.equal(await readFile(path.join(target, 'kept', 'SKILL.md'), 'utf8'), '---\nname: kept\n---\n# Vault\n');
});

test('a concurrent cleanup cannot prune a skill between add and assignment', async (t) => {
  const { home, vault } = await fixture(t);
  const targetPath = path.join(home, 'target');
  await addTarget({ vaultPath: vault, deviceId: 'test-device', name: 'codex', targetPath, autoImport: false });
  await setVaultPolicy({ vaultPath: vault, name: 'delete_unassigned_skills', enabled: true });
  const source = await makeSkill(home, 'example', '# Keep me');

  // Let the daemon finish a full sync at the first opportunity after registration.
  const preload = path.join(home, 'cleanup.mjs');
  await writeFile(preload, `
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const rmdir = fs.rmdir;
fs.rmdir = async (folder, ...args) => {
  await rmdir(folder, ...args);
  if (!folder.endsWith(path.join('references', 'lock'))) return;
  if (!JSON.parse(await fs.readFile('vault/registry.json', 'utf8')).skills.example) return;
  fs.rmdir = rmdir;
  syncBuiltinESMExports();
  execFileSync(process.execPath, [process.argv[1], 'sync'], { timeout: 20_000 });
  await fs.writeFile('synced', 'yes');
};
syncBuiltinESMExports();
`);
  await runCli(home, ['add', source, '--target', 'codex'], { cwd: home, nodeArgs: ['--import', preload] });

  assert.equal(await readFile(path.join(home, 'synced'), 'utf8'), 'yes');
  assert.deepEqual((await loadDevice(vault, 'test-device')).installed, { example: ['codex'] });
  assert.match(await readFile(path.join(targetPath, 'example', 'SKILL.md'), 'utf8'), /# Keep me/);
});

test('remote add stops at the first failed assignment write before copying later skills', {
  skip: !process.getuid || process.getuid() === 0,
}, async (t) => {
  const { home, vault, cli } = await fixture(t);
  await addTarget({
    vaultPath: vault, deviceId: 'test-device', name: 'codex', targetPath: path.join(home, '.codex', 'skills'), autoImport: false,
  });
  const source = path.join(home, 'remote');
  await makeSkill(source, 'alpha', '# Alpha');
  await makeSkill(source, 'beta', '# Beta');
  await commitFixture(source);
  const before = { heads: await gitHeads(home, vault), installed: (await loadDevice(vault, 'test-device')).installed };
  const devices = path.join(vault, 'devices');
  await chmod(devices, 0o555);
  try {
    await assert.rejects(cli(['add', 'example/two', '--target', 'codex'], {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/example/two.git',
    }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /EACCES/);
      return true;
    });
  } finally {
    await chmod(devices, 0o755);
  }

  assert.deepEqual(await readdir(path.join(vault, 'skills')), ['alpha']);
  assert.deepEqual((await loadDevice(vault, 'test-device')).installed, before.installed);
  assert.deepEqual(await gitHeads(home, vault), before.heads);
});
