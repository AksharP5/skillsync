import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import { cliEnv, cliPath, runCli, writeCliConfig } from '../test-support/cli.js';
import { seedReadmeVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import {
  addTarget,
  applyLinks,
  defaultDeviceId,
  installSkill,
  loadDevice,
  loadLocalDevice,
  scanTargets,
  setGlobalInstructionsProfile,
  setTargetAutoImport,
} from '../src/core/device.js';
import { exists, writeJson } from '../src/core/fs.js';
import { git, gitPrivatePath } from '../src/core/git.js';
import { generateGroups } from '../src/core/groups.js';
import { sweepUnusedGlobalInstructionProfiles } from '../src/core/instructions.js';
import {
  assignPluginProfile,
  loadPluginAssignment,
  loadPluginState,
  savePluginProfile,
  syncPlugins,
} from '../src/core/plugins.js';
import { ensureVault, loadRegistry, rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';

const execFileAsync = promisify(execFile);

test('showing one device reads only its records and still checks its exact ID', async (t) => {
  const { home, vault } = await configuredVault(t);
  await ensureVault(vault);
  await writeJson(path.join(vault, 'state', 'office.json'), {
    version: 1, device_id: 'office', display_name: 'Office PC', applied_generation: 7,
  });
  await writeFile(path.join(vault, 'state', 'broken.json'), '{');

  const show = (id) => runCli(home, ['device', 'show', id]);
  assert.match((await show('office')).stdout, /Office PC \(office\)/);
  assert.match((await runCli(home, ['installed', '--device', 'office'])).stdout, /Office PC/);
  await assert.rejects(show('Office'), /Unknown device: Office/);
  await assert.rejects(show('broken'), /Cannot read device state.*broken\.json/);
  await assert.rejects(runCli(home, ['device', 'list']), /Cannot read device state.*broken\.json/);
});

test('pack installation saves one desired snapshot after validating every member', async (t) => {
  const { home, vault } = await configuredVault(t, { checkout: 'vault' });
  for (const name of ['first', 'second']) await makeSkill(path.join(vault, 'skills'), name);
  await rebuildRegistry(vault);
  const packPath = path.join(vault, 'packs', 'example.json');
  await writeJson(packPath, { name: 'example', skills: ['first', 'missing'] });
  const before = await loadDevice(vault, 'test-device');
  const install = () => runCli(home, ['pack', 'install', 'example', '--global']);

  await assert.rejects(install, /Skill not found in vault: missing/);
  const failed = await loadDevice(vault, 'test-device');
  assert.deepEqual(failed.global_installed, before.global_installed);
  assert.equal(failed.desired_generation, before.desired_generation);

  await writeJson(packPath, { name: 'example', skills: ['first', 'second'] });
  const { stdout } = await install();
  assert.equal(stdout, 'Installed first -> global\nInstalled second -> global\nInstalled pack example (2 skills).\n');
  const installed = await loadDevice(vault, 'test-device');
  assert.deepEqual(installed.global_installed, ['first', 'second']);
  assert.equal(installed.desired_generation, before.desired_generation + 1);
  assert.equal(installed.applied_generation, installed.desired_generation);
});

test('pack commands can use option-shaped names after the end-of-options marker', async (t) => {
  const { home, vault } = await configuredVault(t, { checkout: 'vault' });
  const target = path.join(home, 'target');
  await addTarget({ vaultPath: vault, deviceId: 'test-device', name: 'codex', targetPath: target, autoImport: false });
  const names = ['--help', '-demo', '-t', '--'];
  for (const [i, pack] of names.entries()) {
    const skill = `member-${i}`;
    await makeSkill(path.join(vault, 'skills'), skill);
    await writeJson(path.join(vault, 'packs', `${pack}.json`), { name: pack, skills: [skill] });
  }
  await rebuildRegistry(vault);

  const head = await git(['rev-parse', 'HEAD'], vault);
  const before = await loadDevice(vault, 'test-device');
  for (const invalid of [
    ['install', '--target', '--', '--help'], ['install', '--bogus', '--', '--help'],
    ['install', '--'], ['install', '--', '--help', 'extra'], ['install', '--', '../unsafe'],
    ['show', '--', '-demo', '--global'],
  ]) {
    await assert.rejects(runCli(home, ['pack', ...invalid]), /Usage: skillsync pack|Pack name must be/);
  }
  assert.match((await runCli(home, ['pack', 'install', '--help', '--', '-demo'])).stdout, /Usage:/);
  assert.deepEqual(await loadDevice(vault, 'test-device'), before);
  assert.deepEqual(await git(['rev-parse', 'HEAD'], vault), head);

  for (const [i, pack] of names.entries()) {
    const skill = `member-${i}`;
    assert.equal((await runCli(home, ['packs', 'show', '--', pack])).stdout, `${pack} (1 skills)\n- ${skill}\n`);
    await runCli(home, ['pack', 'install', '--target', 'codex', '--', pack]);
    assert.equal(await readFile(path.join(target, skill, 'SKILL.md'), 'utf8'), '# Skill\n');
  }
});

for (const [requested, declared] of [['Tools', 'tools'], ['café', 'cafe\u0301']]) {
  test(`pack commands reject ${requested} declaring ${declared} and install the requested pack after repair`, async (t) => {
    const home = await tempDir(t);
    const vault = path.join(home, 'vault');
    await seedConfiguredVault(home, vault);
    const targetPath = path.join(home, 'target');
    const remote = path.join(home, '.skillsync', 'test-remote.git');
    const head = async () => (await git(['rev-parse', 'refs/heads/main'], remote)).stdout;
    for (const skill of ['first', 'second']) {
      await makeSkill(path.join(vault, 'skills'), skill, `# ${skill}\n`);
    }
    await rebuildRegistry(vault);
    await addTarget({ vaultPath: vault, deviceId: 'test-device', name: 'codex', targetPath, autoImport: false });
    const packPath = path.join(vault, 'packs', `${requested}.json`);
    await writeJson(path.join(vault, 'groups.json'), { packs: { [requested]: ['first'], [declared]: ['second'] } });
    await writeJson(packPath, { name: declared, skills: ['second'], generated_by: 'skillsync groups' });
    await git(['add', '-A'], vault);
    await git(['commit', '-m', 'Seed a pack produced on a folding device'], vault);
    await git(['push'], vault);
    const remoteHead = await head();
    const files = [packPath, path.join(vault, 'devices', 'test-device.json')];
    const snapshot = () => Promise.all(files.map((file) => readFile(file)));
    const before = await snapshot();
    const aliased = await exists(path.join(vault, 'packs', `${declared}.json`));
    const show = () => runCli(home, ['pack', 'show', requested]);
    const install = () => runCli(home, ['pack', 'install', requested, '--target', 'codex']);

    const { stdout, stderr } = await runCli(home, ['pack', 'list']);
    assert.equal(stdout, aliased ? `${declared}\t1 skills\t\n` : '');
    if (!aliased) assert.match(stderr, /Skipping pack name mismatch/);
    for (const command of [show, install]) {
      await assert.rejects(command, aliased ? /Ambiguous pack name/ : /Pack name mismatch/);
    }
    assert.deepEqual(await snapshot(), before);
    assert.equal(await head(), remoteHead);
    assert.equal(await exists(path.join(targetPath, 'second')), false);

    await writeJson(packPath, { name: requested, skills: ['first'], generated_by: 'skillsync groups' });
    assert.equal((await show()).stdout, `${requested} (1 skills)\n- first\n`);
    await install();
    assert.equal(await readFile(path.join(targetPath, 'first', 'SKILL.md'), 'utf8'), '# first\n');
    assert.equal(await exists(path.join(targetPath, 'second')), false);
    const published = JSON.parse((await git(['show', 'main:devices/test-device.json'], remote)).stdout);
    assert.deepEqual(published.installed, { first: ['codex'] });
    assert.notEqual(await head(), remoteHead);
  });
}

test('single-skill commands keep literal names separate from options and deletion confirmation', async (t) => {
  const { home, vault } = await configuredVault(t, { checkout: 'vault' });
  const target = path.join(home, 'codex');
  const device = { vaultPath: vault, deviceId: 'test-device' };
  await addTarget({ ...device, name: 'codex', targetPath: target, autoImport: false });
  const names = ['--help', '-h', '--global', '--device', '-t', '--yes', '-y', '--'];
  for (const name of names) await makeSkill(path.join(vault, 'skills'), name);
  await rebuildRegistry(vault);

  for (const [command, option] of [['install', '--global'], ['uninstall', '--global'], ['delete', '--yes']]) {
    assert.match((await runCli(home, [command, '--help', '--', '--help'])).stdout, new RegExp(`^Usage:\\n  skillsync ${command} `));
    await assert.rejects(runCli(home, [command, '--', '--help', option]), /Unexpected argument/);
  }

  for (const name of names) {
    await runCli(home, ['install', '--target', 'codex', '--', name]);
    const installed = await loadDevice(vault, device.deviceId);
    assert.deepEqual(installed.installed[name], ['codex']);
    assert.ok(!installed.global_installed.includes(name));
    assert.equal(await readFile(path.join(target, name, 'SKILL.md'), 'utf8'), '# Skill\n');

    if (name === '--global') await runCli(home, ['install', '--global', '--', name]);
    await runCli(home, ['uninstall', '-t', 'codex', '--', name]);
    const uninstalled = await loadDevice(vault, device.deviceId);
    assert.ok(!Object.hasOwn(uninstalled.installed, name));
    assert.equal(uninstalled.global_installed.includes(name), name === '--global');
    await assert.rejects(lstat(path.join(target, name)), { code: 'ENOENT' });

    const folder = path.join(vault, 'skills', name);
    if (['--yes', '-y'].includes(name)) {
      await assert.rejects(runCli(home, ['delete', '--', name]), /Refusing to delete without --yes/);
      assert.equal(await readFile(path.join(folder, 'SKILL.md'), 'utf8'), '# Skill\n');
    }
    const confirmation = name === '-y' ? '-y' : '--yes';
    assert.equal((await runCli(home, ['delete', confirmation, '--', name])).stdout, `Deleted ${name} from the vault.\n`);
    await assert.rejects(lstat(folder), { code: 'ENOENT' });
  }
});

test('group generation rejects malformed config before committing or deleting packs', async (t) => {
  const { home, vault } = await configuredVault(t, { checkout: 'vault' });
  await makeSkill(path.join(vault, 'skills'), 'demo');
  await rebuildRegistry(vault);
  await writeJson(path.join(vault, 'groups.json'), { packs: { starter: ['demo'] } });
  await generateGroups({ vaultPath: vault });
  await git(['add', '-A'], vault);
  await git(['commit', '-m', 'generated pack fixture'], vault);
  await git(['push'], vault);
  const beforeHead = await git(['rev-parse', 'HEAD'], vault);
  const files = ['README.md', 'GROUPS.md', 'packs/starter.json', 'groups/starter.md'];
  const before = await Promise.all(files.map((file) => readFile(path.join(vault, file), 'utf8')));
  for (const config of [
    null,
    { packs: { starter: { title: 'Starter' } } },
    { packs: { starter: { title: 'Starter', skill: ['demo'] } } },
  ]) {
    await writeJson(path.join(vault, 'groups.json'), config);

    await assert.rejects(
      runCli(home, ['groups']),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /groups\.json/);
        return true;
      },
    );

    assert.deepEqual(await git(['rev-parse', 'HEAD'], vault), beforeHead);
    assert.deepEqual(await git(['rev-parse', 'origin/main'], vault), beforeHead);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(path.join(vault, file), 'utf8'))), before);
  }
});

async function configuredVault(t, { checkout = '.skillsync/repo', deviceId = 'test-device' } = {}) {
  const home = await tempDir(t);
  const vault = path.join(home, checkout);
  await seedConfiguredVault(home, vault, deviceId);
  return { home, vault, deviceId };
}

async function seedConfiguredVault(home, vault, deviceId = 'test-device') {
  await seedReadmeVault(vault, path.join(home, '.skillsync', 'test-remote.git'));
  await writeCliConfig(home, vault, deviceId, 2);
}

async function setupEnv(home, repoUrl) {
  const bin = path.join(home, 'bin');
  await mkdir(bin, { recursive: true });
  const gh = path.join(bin, 'gh');
  await writeFile(gh, `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then exit 0; fi
if [ "$1 $2" = "api user" ]; then echo owner; exit 0; fi
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  if [ -n "$SKILLSYNC_TEST_EXPECTED_REPO" ] && [ "$3" != "$SKILLSYNC_TEST_EXPECTED_REPO" ]; then exit 1; fi
  printf '%s\\n' "$SKILLSYNC_TEST_REPO_VIEW"
  exit 0
fi
exit 1
`);
  await chmod(gh, 0o755);
  return {
    ...cliEnv(home),
    PATH: `${bin}:${process.env.PATH}`,
    SKILLSYNC_TEST_REPO_VIEW: JSON.stringify({ isPrivate: true, url: repoUrl }),
  };
}

for (const mode of ['existing', 'owned', 'cancel']) {
  test(`interactive setup respects the ${mode} vault choice`, async (t) => {
    const home = await tempDir(t);
    const repo = path.join(home, 'remote.git');
    const checkout = path.join(home, 'checkout');
    await git(['init', '--bare', '-b', 'main', repo]);
    const url = `file://${repo}`;
    const env = await setupEnv(home, url);
    const preload = await writePromptPreload(home, `import assert from 'node:assert/strict';
const mode = process.env.SKILLSYNC_TEST_SETUP_MODE;
export async function select({choices}) {
  if (mode === 'cancel') return null;
  const label = mode === 'owned' ? /Create or use owner/ : /existing GitHub repo/;
  const choice = choices.find(({name}) => label.test(name));
  assert.ok(choice, 'Expected a setup option matching ' + label);
  return choice.value;
}
export async function input() { return mode === 'existing' ? 'team/shared' : 'my-vault'; }
export async function checkbox() { return []; }
`);
    await runCli(home, ['setup', '--path', checkout], {
      nodeArgs: ['--import', preload],
      env: { ...env, SKILLSYNC_TEST_SETUP_MODE: mode, SKILLSYNC_TEST_EXPECTED_REPO: mode === 'owned' ? 'owner/my-vault' : 'team/shared' },
    });
    const configFile = path.join(home, '.config', 'skillsync', 'config.json');
    if (mode === 'cancel') {
      assert.equal(await exists(configFile), false);
      assert.equal(await exists(checkout), false);
    } else {
      assert.equal(JSON.parse(await readFile(configFile, 'utf8')).repoPath, checkout);
      assert.equal((await git(['remote', 'get-url', 'origin'], checkout)).stdout.trim(), url);
    }
  });
}

test('connecting the first device to an empty repository lets every device sync', async (t) => {
  const root = await tempDir(t);
  const remote = path.join(root, 'remote.git');
  await git(['init', '--bare', '-b', 'main', remote]);
  for (const name of ['first', 'second']) {
    const home = path.join(root, name);
    await mkdir(home);
    const env = await setupEnv(home, `file://${remote}`);
    await runCli(home, ['connect', 'test/skills', '--path', path.join(home, 'vault')], { env });
    const { stdout } = await runCli(home, ['sync'], { env });
    assert.match(stdout, /^Synced/);
  }
  const { stdout: roots } = await git(['rev-list', '--max-parents=0', 'main'], remote);
  assert.equal(roots.trim().split('\n').length, 1);
});

async function rejectedFirstPush(t) {
  const root = await tempDir(t);
  const [remote, unrelated] = ['remote.git', 'unrelated.git'].map((name) => path.join(root, name));
  for (const repo of [remote, unrelated]) await git(['init', '--bare', '-b', 'main', repo]);
  async function connect(name) {
    const home = path.join(root, name);
    const vault = path.join(home, 'vault');
    await mkdir(home, { recursive: true });
    const env = {
      ...await setupEnv(home, 'https://github.com/test/skills'),
      // Otherwise two first commits made in the same second are the same commit.
      GIT_AUTHOR_NAME: name,
      GIT_CONFIG_COUNT: '5',
      GIT_CONFIG_KEY_0: `url.file://${remote}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/test/skills',
      GIT_CONFIG_KEY_1: 'remote.pushDefault',
      GIT_CONFIG_VALUE_1: 'unrelated',
      GIT_CONFIG_KEY_2: 'remote.unrelated.url',
      GIT_CONFIG_VALUE_2: `file://${unrelated}`,
      GIT_CONFIG_KEY_3: 'push.default',
      GIT_CONFIG_VALUE_3: 'nothing',
      GIT_CONFIG_KEY_4: 'clone.defaultRemoteName',
      GIT_CONFIG_VALUE_4: 'vault',
    };
    await runCli(home, ['connect', 'test/skills', '--path', vault], { env });
    return { vault, sync: () => runCli(home, ['sync'], { env }) };
  }
  const hook = path.join(remote, 'hooks', 'pre-receive');
  await mkdir(path.dirname(hook), { recursive: true });
  await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(connect('late'), /pre-receive hook declined/);
  await rm(hook);
  return { connect, remote, unrelated };
}

test('connect retries a failed first push, and every push goes to the vault repository', async (t) => {
  const { connect, remote, unrelated } = await rejectedFirstPush(t);
  const { vault, sync } = await connect('late');
  await writeFile(path.join(vault, 'notes.txt'), 'from this device\n');
  await sync();
  assert.equal((await git(['show', 'main:notes.txt'], remote)).stdout, 'from this device\n');
  assert.equal((await git(['for-each-ref'], unrelated)).stdout, '');
});

test('a vault that missed its first push explains why it cannot join another history', async (t) => {
  const { connect } = await rejectedFirstPush(t);
  await connect('first');
  const { sync } = await connect('late');
  await assert.rejects(sync(), /shares no history with its GitHub repository/);
});

test('connect checks privacy for every supported spelling of the same GitHub repo', async (t) => {
  const home = await tempDir(t);
  const remote = path.join(home, 'remote.git');
  await git(['init', '--bare', remote]);
  const url = `file://${remote}`;
  const env = await setupEnv(home, url);
  const configFile = path.join(home, '.config', 'skillsync', 'config.json');
  for (const [index, repo] of [
    'acme/skills', 'acme/skills.git', 'git@github.com:acme/skills.git',
    'https://github.com/acme/skills/', 'ssh://git@github.com/acme/skills.git',
  ].entries()) {
    const checkout = path.join(home, `checkout-${index}`);
    const args = ['connect', repo, '--path', checkout];
    const before = await exists(configFile) ? await readFile(configFile, 'utf8') : null;
    await assert.rejects(runCli(home, args, { env: {
      ...env, SKILLSYNC_TEST_REPO_VIEW: JSON.stringify({ isPrivate: false, url }),
    } }), /acme\/skills exists but is not private/, repo);
    assert.equal(await exists(checkout), false);
    assert.equal(await exists(configFile) ? await readFile(configFile, 'utf8') : null, before);
    await runCli(home, args, { env });
    assert.equal(JSON.parse(await readFile(configFile, 'utf8')).repoPath, checkout);
    assert.equal((await git(['remote', 'get-url', 'origin'], checkout)).stdout.trim(), url);
  }
});

for (const interactive of [false, true]) {
  test(`${interactive ? 'interactive menu' : 'status'} stops on invalid config without touching the default vault`, async (t) => {
    const { home, vault } = await configuredVault(t);
    const configPath = path.join(home, '.config', 'skillsync', 'config.json');
    await writeFile(configPath, '{');
    const nodeArgs = interactive ? ['--import', 'data:text/javascript,process.stdin.isTTY=true'] : [];

    await assert.rejects(
      () => runCli(home, interactive ? [] : ['status'], { nodeArgs, timeout: 5000 }),
      (error) => {
        assert.equal(error.code, 1);
        assert.ok(error.stderr.includes(configPath));
        assert.match(error.stderr, /Cannot read SkillSync config/);
        assert.doesNotMatch(error.stdout, /Run setup now/);
        return true;
      },
    );
    assert.equal(await readFile(configPath, 'utf8'), '{');
    assert.equal(await exists(path.join(vault, 'registry.json')), false);
    assert.equal(await exists(await gitPrivatePath(vault, 'skillsync')), false);
  });
}

test('setup initializes an empty remote and detects the Grok Bot target', async (t) => {
  const home = await tempDir(t);
  const vault = path.join(home, '.skillsync', 'repo');
  const remote = path.join(home, 'vault.git');
  await git(['init', '--bare', '--initial-branch=main', remote]);
  await mkdir(path.join(home, 'agent-data'));

  await runCli(home, [
    'setup', '--repo', 'test/skills', '--path', vault, '--yes',
  ], {
    cwd: path.resolve('.'),
    env: await setupEnv(home, `file://${remote}`),
  });

  const config = JSON.parse(await readFile(path.join(home, '.config', 'skillsync', 'config.json')));
  const device = await loadLocalDevice(vault, config.deviceId);
  assert.equal(device.targets.grok.path, '~/agent-data/workflows');
  const { stdout: upstream } = await git(['rev-parse', '--abbrev-ref', '@{u}'], vault);
  const { stdout: localHead } = await git(['rev-parse', 'HEAD'], vault);
  const { stdout: remoteHead } = await git(['rev-parse', 'refs/heads/main'], remote);
  assert.equal(upstream.trim(), 'origin/main');
  assert.equal(localHead, remoteHead);
});

test('setup detects OpenCode skills under a custom XDG config directory', async (t) => {
  const home = await tempDir(t);
  const vault = path.join(home, '.skillsync', 'repo');
  const remote = path.join(home, 'vault.git');
  const configHome = path.join(home, 'custom config');
  const skills = path.join(configHome, 'opencode', 'skills');
  await git(['init', '--bare', remote]);
  await mkdir(skills, { recursive: true });

  await runCli(home, [
    'setup', '--repo', 'test/skills', '--path', vault, '--yes',
  ], {
    env: { ...await setupEnv(home, `file://${remote}`), XDG_CONFIG_HOME: configHome },
  });

  const config = JSON.parse(await readFile(path.join(home, '.config', 'skillsync', 'config.json')));
  const device = await loadLocalDevice(vault, config.deviceId);
  assert.equal(device.targets.opencode?.path, skills);
});

for (const command of ['setup', 'connect']) {
  test(`${command} keeps a relative vault path anchored when commands run elsewhere`, async (t) => {
    const home = await realpath(await tempDir(t));
    const original = path.join(home, 'original');
    const elsewhere = path.join(home, 'elsewhere');
    const vault = path.join(original, 'vault');
    const remote = path.join(home, 'vault.git');
    await mkdir(original);
    await mkdir(elsewhere);
    await git(['init', '--bare', remote]);
    const env = await setupEnv(home, `file://${remote}`);
    const args = command === 'setup'
      ? ['setup', '--repo', 'test/skills', '--path', './vault', '--yes']
      : ['connect', 'test/skills', '--path', './vault'];

    await runCli(home, args, { cwd: original, env });
    const { stdout } = await runCli(home, ['status'], {
      cwd: elsewhere,
      env,
    });

    assert.ok(stdout.split('\n').includes(`Vault: ${vault}`));
    assert.equal(await exists(path.join(elsewhere, 'vault')), false);
  });
}

test('updating a Hermes target keeps its scan root, copy mode and disabled adoption', async (t) => {
  const home = await tempDir(t);
  const vault = path.join(home, 'vault');
  await seedConfiguredVault(home, vault);
  const scan = path.join(home, '.hermes', 'skills');
  const personal = path.join(scan, 'personal');
  const add = ['target', 'add', 'hermes', personal];
  await makeSkill(scan, 'shared');
  await runCli(home, [...add, '--scan-path', scan, '--no-auto-adopt']);
  await runCli(home, [...add, '--mode', 'copy']);
  const { stdout } = await runCli(home, add);
  assert.match(stdout, /auto-adopt off/);
  const device = await loadLocalDevice(vault, 'test-device');
  assert.deepEqual(device.targets.hermes, { path: personal, scan_path: scan, mode: 'copy', auto_import: false });
  const report = await runCli(home, ['scan', '--json']);
  assert.deepEqual(JSON.parse(report.stdout).skills.map((skill) => skill.name), ['shared']);
});

test('relative target and scan paths stay anchored when syncing and scanning elsewhere', async (t) => {
  const home = await tempDir(t);
  const vault = path.join(home, '.skillsync', 'repo');
  const original = path.join(home, 'original', 'commands');
  const elsewhere = path.join(home, 'elsewhere', 'commands');
  await mkdir(original, { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  await seedConfiguredVault(home, vault);
  await makeSkill(path.join(vault, 'skills'), 'example', '# Canonical skill\n');
  await rebuildRegistry(vault);
  const targets = [];
  for (const mode of ['copy', 'symlink']) {
    for (const prefix of ['.', '..']) {
      const name = `${mode}-${prefix === '.' ? 'here' : 'parent'}`;
      const targetPath = `${prefix}/${name}/skills`;
      const scanPath = `${prefix}/${name}/discovery`;
      await runCli(home, ['target', 'add', name, targetPath, '--mode', mode, '--scan-path', scanPath, '--no-auto-adopt'], { cwd: original });
      await makeSkill(path.resolve(original, scanPath), `original-${name}`);
      await makeSkill(path.resolve(elsewhere, scanPath), `elsewhere-${name}`);
      targets.push({ name, targetPath, mode });
    }
  }

  await runCli(home, ['install', 'example', '--target', targets.map(({ name }) => name).join(',')], { cwd: elsewhere });
  await runCli(home, ['sync', '--no-pull'], { cwd: elsewhere });
  const { stdout } = await runCli(home, ['scan', '--json'], { cwd: elsewhere });
  for (const { mode, targetPath } of targets) {
    const projection = path.resolve(original, targetPath, 'example');
    assert.equal((await lstat(projection)).isSymbolicLink(), mode === 'symlink');
    assert.equal(await readFile(path.join(projection, 'SKILL.md'), 'utf8'), '# Canonical skill\n');
    assert.equal(await exists(path.resolve(elsewhere, targetPath, 'example')), false);
  }
  assert.deepEqual(JSON.parse(stdout).skills.map((skill) => skill.name).sort(), targets.map(({ name }) => `original-${name}`).sort());
});

const codexInstructionsPath = './codex/AGENTS.md';
const opencodeInstructionsPath = './opencode/AGENTS.md';
const personalInstructionsPath = './personal/AGENTS.md';
for (const { name, lists, expected } of [
  {
    name: 'overlapping lists',
    lists: [codexInstructionsPath, `${codexInstructionsPath},${opencodeInstructionsPath}`],
    expected: [codexInstructionsPath, opencodeInstructionsPath],
  },
  {
    name: 'reversed lists with blanks and duplicates',
    lists: [` ${opencodeInstructionsPath}, , ${opencodeInstructionsPath} `, `${codexInstructionsPath}, ${opencodeInstructionsPath}`],
    expected: [opencodeInstructionsPath, codexInstructionsPath],
  },
  {
    name: 'a third list and a relative alias',
    lists: [
      `${codexInstructionsPath},${opencodeInstructionsPath}`,
      `${opencodeInstructionsPath},./codex/./AGENTS.md`,
      `${personalInstructionsPath},${codexInstructionsPath}`,
    ],
    expected: [codexInstructionsPath, opencodeInstructionsPath, personalInstructionsPath],
  },
]) {
  test(`repeated instruction paths stay anchored through sync, unlink, and disable (${name})`, async (t) => {
    const home = await realpath(await tempDir(t));
    const vault = path.join(home, '.skillsync', 'repo');
    const original = path.join(home, 'original');
    const elsewhere = path.join(home, 'elsewhere');
    const content = '# Local instructions\n';
    await mkdir(original);
    await mkdir(elsewhere);
    await seedConfiguredVault(home, vault);
    await writeFile(path.join(original, 'AGENTS.md'), content);
    const cli = (args, cwd) => runCli(home, args, { cwd });

    await cli(['instructions', 'import', '--name', 'workstation', '--from', './AGENTS.md',
      ...lists.flatMap((list) => ['--to', list])], original);
    const destinations = expected.map((target) => path.resolve(original, target));
    for (const destination of destinations) {
      assert.equal(await readFile(destination, 'utf8'), content);
      assert.equal((await lstat(destination)).isSymbolicLink(), true);
    }
    const configured = (await loadLocalDevice(vault, 'test-device')).instructions.agents.paths;
    assert.deepEqual(configured.filter((target) => target.startsWith(original + path.sep)), destinations);
    await cli(['sync', '--no-pull'], elsewhere);

    for (const target of expected) {
      assert.equal(await exists(path.resolve(elsewhere, target)), false);
    }
    await cli(['instructions', 'unlink', opencodeInstructionsPath], original);
    await cli(['instructions', 'disable'], elsewhere);

    for (const destination of destinations) {
      assert.equal((await lstat(destination)).isFile(), true);
      assert.equal(await readFile(destination, 'utf8'), content);
    }
  });
}

for (const mode of ['copy', 'symlink']) {
  test(`rerunning setup preserves a configured ${mode} target and its installed skills`, async (t) => {
    const home = await tempDir(t);
    const vault = path.join(home, '.skillsync', 'repo');
    const targetPath = path.join(home, 'custom-codex', 'skills');
    const scanPath = path.dirname(targetPath);
    const deviceId = defaultDeviceId();
    await seedConfiguredVault(home, vault, deviceId);
    await git(['remote', 'set-url', 'origin', 'https://github.com/test/skills'], vault);
    await git(['remote', 'set-url', '--push', 'origin', path.join(home, '.skillsync', 'test-remote.git')], vault);
    await mkdir(path.join(home, '.codex'));
    await makeSkill(path.join(vault, 'skills'), 'installed-skill');
    await rebuildRegistry(vault);
    await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath, scanPath, mode, autoImport: false });
    await installSkill({ vaultPath: vault, deviceId, skillName: 'installed-skill', targets: ['codex'] });
    await applyLinks({ vaultPath: vault, deviceId });

    await runCli(home, [
      'setup', '--repo', 'test/skills', '--path', vault, '--yes',
    ], {
      cwd: path.resolve('.'),
      env: await setupEnv(home, 'https://github.com/test/skills'),
    });

    const device = await loadLocalDevice(vault, deviceId);
    assert.deepEqual(device.targets.codex, { path: targetPath, scan_path: scanPath, mode, auto_import: false });
    const projection = path.join(targetPath, 'installed-skill');
    assert.equal((await lstat(projection)).isSymbolicLink(), mode === 'symlink');
    assert.equal(await readFile(path.join(projection, 'SKILL.md'), 'utf8'), '# Skill\n');
    assert.equal(await exists(path.join(home, '.codex', 'skills', 'installed-skill')), false);
  });
}

test('rerunning stale setup preserves remote additions, edits, and deletions when publishing a new target', async (t) => {
  const home = await tempDir(t);
  const vault = path.join(home, 'vault');
  const remote = path.join(home, 'vault.git');
  const other = path.join(home, 'other');
  await git(['init', '--bare', '--initial-branch=main', remote]);
  const env = await setupEnv(home, `file://${remote}`);
  const args = ['setup', '--repo', 'test/skills', '--path', vault, '--yes'];
  await runCli(home, args, { env });

  await git(['clone', '--branch', 'main', remote, other]);
  // Keep the GitHub identity check while routing Git transfers to the local fixture.
  const repoUrl = 'https://github.com/test/skills';
  await git(['remote', 'set-url', 'origin', repoUrl], vault);
  await git(['remote', 'set-url', '--push', 'origin', remote], vault);
  const { stdout: gitPath } = await execFileAsync('sh', ['-c', 'command -v git']);
  const gitShim = path.join(home, 'bin', 'git');
  await writeFile(gitShim, `#!/bin/sh
if [ "$1" = "fetch" ]; then
  exec "$SKILLSYNC_TEST_GIT" -c "url.file://$SKILLSYNC_TEST_REMOTE.insteadOf=${repoUrl}" "$@"
fi
exec "$SKILLSYNC_TEST_GIT" "$@"
`);
  await chmod(gitShim, 0o755);
  const setupEnvironment = {
    ...env,
    SKILLSYNC_TEST_REPO_VIEW: JSON.stringify({ isPrivate: true, url: repoUrl }),
    SKILLSYNC_TEST_GIT: gitPath.trim(),
    SKILLSYNC_TEST_REMOTE: remote,
  };
  const note = 'remote-note.txt';
  for (const [target, agentDir, targetPath, content] of [
    ['codex', '.codex', '~/.codex/skills', 'Added by another device\n'],
    ['claude', '.claude', '~/.claude/skills', 'Edited by another device\n'],
    ['grok', 'agent-data', '~/agent-data/workflows', null],
  ]) {
    await git(['pull', '--ff-only'], other);
    if (content === null) await unlink(path.join(other, note));
    else await writeFile(path.join(other, note), content);
    await git(['add', note], other);
    await git(['commit', '-m', `update note before detecting ${target}`], other, { env: setupEnvironment });
    await git(['push'], other);
    const remoteChange = (await git(['rev-parse', 'HEAD'], other)).stdout.trim();
    assert.notEqual((await git(['rev-parse', 'HEAD'], vault)).stdout.trim(), remoteChange);
    await mkdir(path.join(home, agentDir));

    const { stdout } = await runCli(home, args, { env: setupEnvironment });
    assert.match(stdout, /SkillSync setup complete/);
    if (content === null) await assert.rejects(readFile(path.join(vault, note)), { code: 'ENOENT' });
    else assert.equal(await readFile(path.join(vault, note), 'utf8'), content);
    const device = await loadLocalDevice(vault, defaultDeviceId());
    assert.equal(device.targets[target].path, targetPath);
    const { stdout: reported } = await git(['show', `main:state/${device.device_id}.json`], remote);
    assert.equal(JSON.parse(reported).targets[target].auto_adopt, true);
    await git(['merge-base', '--is-ancestor', remoteChange, 'main'], remote);
    assert.equal((await git(['rev-parse', 'HEAD'], vault)).stdout, (await git(['rev-parse', 'main'], remote)).stdout);
    assert.equal((await git(['status', '--porcelain'], vault)).stdout, '');
  }
});

for (const scope of ['target', 'device']) {
  test(`enabling ${scope} adoption keeps drafts from the disabled period local`, async (t) => {
    const { home, vault } = await configuredVault(t);
    const codex = path.join(home, 'codex');
    const claude = path.join(home, 'claude');
    await runCli(home, ['target', 'add', 'claude', claude]);
    await runCli(home, ['target', 'add', 'codex', codex, '--no-auto-adopt']);
    const draft = await makeSkill(codex, 'private-draft');
    await makeSkill(claude, 'pending');

    await runCli(home, scope === 'target' ? ['target', 'auto-adopt', 'codex', 'on'] : ['auto-adopt', 'on']);
    assert.ok((await lstat(draft)).isDirectory());
    assert.ok((await loadRegistry(vault)).skills.pending);

    const fresh = await makeSkill(codex, 'fresh');
    await runCli(home, ['sync']);
    assert.ok((await lstat(fresh)).isSymbolicLink());
    const remote = path.join(home, '.skillsync', 'test-remote.git');
    const { stdout } = await git(['ls-tree', '--name-only', 'main:skills'], remote);
    assert.deepEqual(stdout.trim().split('\n'), ['fresh', 'pending']);
  });
}

test('changing a target or scan path baselines existing skills before auto-adopting new ones', async (t) => {
  for (const change of ['target', 'scan']) {
    const { home, vault, deviceId } = await configuredVault(t);
    const original = path.join(home, 'original');
    const destination = path.join(home, 'destination');
    const targetPath = change === 'target' ? original : destination;
    const scanPath = change === 'scan' ? original : undefined;
    await addTarget({ vaultPath: vault, deviceId, name: 'grok', targetPath, scanPath });
    await scanTargets({ vaultPath: vault, deviceId });
    await makeSkill(destination, 'existing-local');

    await runCli(home, ['target', 'add', 'grok', destination]);
    assert.equal((await loadRegistry(vault)).skills['existing-local'], undefined, change);
    assert.equal((await lstat(path.join(destination, 'existing-local'))).isDirectory(), true, change);

    await makeSkill(destination, 'new-local');
    await runCli(home, ['sync', '--no-pull']);
    assert.ok((await loadRegistry(vault)).skills['new-local'], change);
    assert.equal((await lstat(path.join(destination, 'new-local'))).isSymbolicLink(), true, change);
  }
});

test('status and list show current skill folders without changing the registry or validating attachments', async (t) => {
  const { home, vault } = await configuredVault(t);
  const skills = path.join(vault, 'skills');
  const previous = await makeSkill(skills, 'removed');
  await rebuildRegistry(vault);
  const registry = await readFile(path.join(vault, 'registry.json'), 'utf8');
  await rename(previous, path.join(skills, 'renamed'));
  const added = await makeSkill(skills, 'added');
  await writeFile(path.join(added, 'unfinished.json'), '{');
  await mkdir(path.join(skills, 'incomplete'));

  assert.match((await runCli(home, ['status'])).stdout, /Available skills: 2\n/);
  assert.deepEqual((await runCli(home, ['list'])).stdout.trim().split('\n'), ['○ added', '○ renamed']);
  assert.equal(await readFile(path.join(vault, 'registry.json'), 'utf8'), registry);
  await assert.rejects(runCli(home, ['check']), /Invalid JSON: .*unfinished.json/);
});

test('scan and installed show current vault membership without rewriting a stale registry', async (t) => {
  const { home, vault, deviceId } = await configuredVault(t);
  const target = path.join(home, 'target');
  const previous = await makeSkill(path.join(vault, 'skills'), 'old');
  await rebuildRegistry(vault);
  await makeSkill(target, 'old');
  await makeSkill(target, 'new');
  await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: target, autoImport: false });
  await scanTargets({ vaultPath: vault, deviceId });
  const registry = path.join(vault, 'registry.json');
  const before = await readFile(registry);
  await rename(previous, path.join(vault, 'skills', 'new'));

  const { skills } = JSON.parse((await runCli(home, ['scan', '--json'])).stdout);
  const { stdout } = await runCli(home, ['installed']);
  assert.deepEqual(skills.map((s) => [s.name, s.in_vault]), [['new', true], ['old', false]]);
  assert.match(stdout, /new  \[local: codex \| in vault\]/);
  assert.match(stdout, /old  \[local: codex \| local only\]/);
  assert.deepEqual(await readFile(registry), before);
});

test('status counts detected folders separately from distinct managed skills', async (t) => {
  for (const detected of [0, 2]) {
    const { home, vault } = await configuredVault(t, { checkout: 'vault' });
    const target = path.join(home, 'target');
    const device = { vaultPath: vault, deviceId: 'test-device' };
    await addTarget({ ...device, name: 'custom', targetPath: target, autoImport: false });
    for (let i = 0; i < detected; i++) await makeSkill(target, `local-${i}`);
    await scanTargets(device);
    for (const name of ['first', 'second']) await makeSkill(path.join(vault, 'skills'), name);
    await rebuildRegistry(vault);
    for (const managed of [0, 1, 2]) {
      if (managed === 1) await installSkill({ ...device, skillName: 'first', targets: ['global', 'custom'] });
      if (managed === 2) await installSkill({ ...device, skillName: 'second', targets: ['global'] });
      const { stdout } = await runCli(home, ['status']);
      assert.ok(stdout.split('\n').includes(`Installed here: ${detected} local detected, ${managed} SkillSync-managed`), stdout);
    }
  }
});

async function linkedSkillVault(t, skillName, body) {
  const { home, vault, deviceId } = await configuredVault(t);
  const target = path.join(home, '.codex', 'skills');
  await makeSkill(path.join(vault, 'skills'), skillName, body);
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: target, mode: 'symlink' });
  await installSkill({ vaultPath: vault, deviceId, skillName, targets: ['codex'] });
  await applyLinks({ vaultPath: vault, deviceId });
  return { home, vault, target, deviceId };
}

test('list sorts the local targets separately from the assigned ones for each skill', async (t) => {
  const { home, vault, deviceId } = await linkedSkillVault(t, 'notes', '# Shared\n');
  for (const name of ['claude', 'agents']) {
    const targetPath = path.join(home, `.${name}`, 'skills');
    await makeSkill(targetPath, 'notes', '# Personal\n');
    await addTarget({ vaultPath: vault, deviceId, name, targetPath, autoImport: false });
  }
  await makeSkill(path.join(vault, 'skills'), 'draft');
  await scanTargets({ vaultPath: vault, deviceId });

  const { stdout } = await runCli(home, ['list']);
  assert.equal(stdout, '○ draft\n✓ notes  [managed: codex | local: agents, claude]\n');
});

test('installed command shows concrete paths for managed symlink projections', async (t) => {
  const { home, vault, target } = await linkedSkillVault(t, 'bog-hyperframes', '# Bog\n');

  const { stdout } = await runCli(home, ['installed']);

  assert.match(stdout, /bog-hyperframes  \[managed: codex \| in vault\]/);
  assert.match(stdout, new RegExp(`codex: ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/bog-hyperframes -> ${path.join(vault, 'skills', 'bog-hyperframes').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('installed uses the same assignment for a skill label and its path during a concurrent change', async (t) => {
  const { home, vault, deviceId, target } = await linkedSkillVault(t, 'notes', '# Notes\n');
  await addTarget({ vaultPath: vault, deviceId, name: 'claude', targetPath: path.join(home, '.claude', 'skills') });
  const manifest = path.join(vault, 'devices', `${deviceId}.json`);
  const preload = path.join(home, 'switch-target.mjs');
  await writeFile(preload, `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFile;
fs.readFile = async (file, ...args) => {
  const contents = await read(file, ...args);
  if (file === ${JSON.stringify(manifest)}) {
    fs.readFile = read;
    syncBuiltinESMExports();
    const next = JSON.parse(contents);
    next.generation++;
    next.installed.notes = ['claude'];
    await fs.writeFile(file, JSON.stringify(next));
  }
  return contents;
};
syncBuiltinESMExports();
`);
  const { stdout } = await runCli(home, ['installed'], { nodeArgs: ['--import', preload] });
  assert.match(stdout, /notes  \[managed: codex/);
  assert.ok(stdout.includes(`-> codex: ${path.join(target, 'notes')}`), stdout);
  const next = await runCli(home, ['installed']);
  assert.match(next.stdout, /notes  \[managed: claude/);
  assert.match(next.stdout, /-> claude: .*notes \(missing/);
});

test('installed command marks missing managed projections', async (t) => {
  const { home, target } = await linkedSkillVault(t, 'paper-mcp', '# Paper\n');
  await rm(path.join(target, 'paper-mcp'));

  const { stdout } = await runCli(home, ['installed']);

  assert.match(stdout, /paper-mcp  \[managed: codex \| in vault\]/);
  assert.match(stdout, /codex: .*paper-mcp \(missing; run skillsync sync\)/);
});

test('installed distinguishes a missing vault source from a missing projection', async (t) => {
  const { home, vault } = await linkedSkillVault(t, 'notes', '# Notes\n');
  await rename(path.join(vault, 'skills', 'notes'), path.join(vault, 'skills', 'memos'));
  const { stdout } = await runCli(home, ['installed']);
  assert.match(stdout, /codex: notes is no longer in the vault/);
  assert.ok((await loadRegistry(vault)).skills.notes);
});

async function vaultWithTwoDevices(t, skillName, body, {
  deviceId = 'controller', remoteId = 'remote', remoteFolder = 'remote-codex-skills',
} = {}) {
  const { home, vault } = await configuredVault(t, { deviceId });
  const remoteTarget = path.join(home, remoteFolder);
  await makeSkill(path.join(vault, 'skills'), skillName, body);
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: path.join(home, '.codex', 'skills') });
  await addTarget({ vaultPath: vault, deviceId: remoteId, name: 'codex', targetPath: remoteTarget });
  return { home, vault, remoteTarget };
}

test('install --device records a pending assignment without touching remote paths', async (t) => {
  const { home, vault, remoteTarget } = await vaultWithTwoDevices(t, 'paper-mcp', '# Paper\n');

  const { stdout } = await runCli(home, ['install', 'paper-mcp', '--device', 'remote', '--target', 'codex']);

  assert.match(stdout, /Assigned paper-mcp to remote/);
  const remote = await loadDevice(vault, 'remote');
  assert.deepEqual(remote.installed['paper-mcp'], ['codex']);
  assert.ok(remote.desired_generation > remote.applied_generation);
  await assert.rejects(() => lstat(path.join(remoteTarget, 'paper-mcp')));
});

test('uninstall --device defers cleanup until the remote device reports the removal', async (t) => {
  const { home, vault } = await vaultWithTwoDevices(t, 'temporary-skill', '# Temporary\n');
  await installSkill({ vaultPath: vault, deviceId: 'remote', skillName: 'temporary-skill', targets: ['codex'] });
  await applyLinks({ vaultPath: vault, deviceId: 'remote' });
  await scanTargets({ vaultPath: vault, deviceId: 'remote' });
  await setVaultPolicy({ vaultPath: vault, name: 'delete_unassigned_skills', enabled: true });

  const { stdout } = await runCli(home, ['uninstall', 'temporary-skill', '--device', 'remote']);

  assert.match(stdout, /will apply on that device's next sync/);
  assert.ok((await loadRegistry(vault)).skills['temporary-skill']);
});

async function uninstallFixture(t) {
  const { home, vault } = await configuredVault(t, { checkout: 'vault', deviceId: 'local' });
  await makeSkill(path.join(vault, 'skills'), 'demo');
  await rebuildRegistry(vault);
  for (const deviceId of ['local', 'remote']) {
    for (const name of ['codex', 'claude']) {
      await addTarget({ vaultPath: vault, deviceId, name, targetPath: path.join(home, deviceId, name), autoImport: false });
    }
    await installSkill({ vaultPath: vault, deviceId, skillName: 'demo', targets: ['codex', 'claude', 'global'] });
    await applyLinks({ vaultPath: vault, deviceId });
  }
  await git(['add', '-A'], vault);
  await git(['commit', '-m', 'seed assignments'], vault);
  await git(['push'], vault);
  const cli = (...args) => runCli(home, ['uninstall', 'demo', ...args], { timeout: 15000 });
  return { home, vault, cli };
}

test('uninstall rejects invalid destination options without changing vault or projections', async (t) => {
  const { home, vault, cli } = await uninstallFixture(t);
  const before = await Promise.all(['local', 'remote'].map((deviceId) => loadLocalDevice(vault, deviceId)));
  const head = await git(['rev-parse', 'HEAD'], vault);
  const cases = [];
  for (const flag of ['--device', '-d', '--target', '-t']) {
    for (const values of [[], [''], ['   '], ['--global']]) cases.push([flag, ...values]);
  }
  for (const flag of ['--target', '-t']) {
    cases.push([flag, ' , , '], ['--global', flag, ' , , '], ['--device', 'remote', flag, ' , , ']);
  }
  cases.push(['--device', 'remote', '-d', ''], ['--target', 'codex', '-t', '']);

  for (const args of cases) {
    await t.test(JSON.stringify(args), async () => {
      await assert.rejects(cli(...args), (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /(?:Missing value|Expected at least one target) for (?:--device|-d|--target|-t)/);
        assert.doesNotMatch(error.stdout, /Removed/);
        return true;
      });
      assert.deepEqual(await Promise.all(['local', 'remote'].map((deviceId) => loadLocalDevice(vault, deviceId))), before);
      assert.deepEqual(await git(['rev-parse', 'HEAD'], vault), head);
      assert.equal((await git(['status', '--porcelain'], vault)).stdout, '');
      for (const deviceId of ['local', 'remote']) {
        for (const target of ['codex', 'claude']) {
          assert.equal(await realpath(path.join(home, deviceId, target, 'demo')), await realpath(path.join(vault, 'skills', 'demo')));
        }
      }
    });
  }
});

// Every subset of destinations can be removed independently. The empty option
// list means remove all, including the device-global assignment.
for (let mask = 0; mask < 8; mask++) {
  const selected = ['codex', 'claude', 'global'].filter((_, bit) => mask & (1 << bit));
  const targets = ['claude', 'codex'].filter((name) => mask && !selected.includes(name));
  const keepGlobal = mask !== 0 && !selected.includes('global');
  const deviceId = mask % 2 ? 'remote' : 'local';
  const args = deviceId === 'remote' ? ['-d', deviceId] : [];
  for (const name of selected) {
    if (name === 'global') args.push('-g');
    else args.push(name === 'claude' && mask !== 7 ? '-t' : '--target', ` ${name}, ${name} `);
  }
  test(`uninstall removes exactly the requested assignments ${JSON.stringify(args)}`, async (t) => {
    const { home, vault, cli } = await uninstallFixture(t);
    const remoteBefore = await loadLocalDevice(vault, 'remote');
    await cli(...args);
    const device = await loadLocalDevice(vault, deviceId);
    assert.deepEqual(device.installed, targets.length ? { demo: targets } : {});
    assert.deepEqual(device.global_installed, keepGlobal ? ['demo'] : []);
    const local = await loadLocalDevice(vault, 'local');
    for (const target of ['codex', 'claude']) {
      assert.equal(await exists(path.join(home, 'local', target, 'demo')), (local.installed.demo || []).includes(target));
    }
    if (deviceId === 'remote') {
      assert.deepEqual(local.installed, { demo: ['claude', 'codex'] });
      assert.deepEqual(local.global_installed, ['demo']);
      assert.equal(device.applied_generation, remoteBefore.applied_generation);
      assert.ok(device.desired_generation > device.applied_generation);
    }
    for (const target of ['codex', 'claude']) {
      assert.equal(await realpath(path.join(home, 'remote', target, 'demo')), await realpath(path.join(vault, 'skills', 'demo')));
    }
    assert.ok((await loadRegistry(vault)).skills.demo);
  });
}

test('scan and sync recognize SKILL.md files and links to files while ignoring invalid markers', async (t) => {
  const { home } = await configuredVault(t, { checkout: 'vault' });
  const scan = path.join(home, 'discovery');
  await runCli(home, ['target', 'add', 'custom', path.join(home, 'target'), '--scan-path', scan, '--no-auto-adopt']);
  const container = path.join(scan, 'container');
  await makeSkill(container, 'regular');
  const draft = await makeSkill(path.join(container, 'SKILL.md'), 'draft');
  const marker = path.join(home, 'instructions.md');
  await writeFile(marker, '---\nname: linked\n---\n# Linked skill\n');
  for (const [folder, target] of [
    ['shortcut', marker], ['outdated', 'absent.md'], ['loop', 'SKILL.md'], ['linked-directory', container],
  ]) {
    await mkdir(path.join(scan, folder));
    await symlink(target, path.join(scan, folder, 'SKILL.md'));
  }
  const missing = path.join(scan, 'missing');
  await symlink('../old/notes', missing, 'dir');

  const { stdout } = await runCli(home, ['scan', '--json']);
  const { skills, brokenLinks } = JSON.parse(stdout);
  assert.deepEqual(skills.map(({ name, path }) => [name, path]), [
    ['linked', 'shortcut'], ['regular', 'container/regular'],
  ]);
  assert.deepEqual(brokenLinks.sort((a, b) => a.path.localeCompare(b.path)), [
    { target: 'custom', path: path.join(scan, 'loop', 'SKILL.md'), destination: 'SKILL.md' },
    { target: 'custom', path: missing, destination: '../old/notes' },
    { target: 'custom', path: path.join(scan, 'outdated', 'SKILL.md'), destination: 'absent.md' },
  ]);
  for (const args of [['scan'], ['sync', '--dry-run'], ['sync', '--no-pull']]) {
    const { stderr } = await runCli(home, args);
    assert.ok(stderr.includes(`Broken skill link [custom]: ${missing} -> ../old/notes`));
  }
  assert.equal(await readlink(missing), '../old/notes');
  const remote = path.join(home, '.skillsync', 'test-remote.git');
  const { stdout: report } = await git(['show', 'main:state/test-device.json'], remote);
  assert.doesNotMatch(report, /old\/notes|brokenLinks|absent\.md/);
  assert.deepEqual(JSON.parse(report).detected.custom.map(({ name }) => name), ['linked', 'regular']);
  assert.equal(await readFile(path.join(draft, 'SKILL.md'), 'utf8'), '# Skill\n');
});

test('dry run warns only about broken links the plan leaves in place', async (t) => {
  const { home, vault, deviceId } = await configuredVault(t);
  const options = { vaultPath: vault, deviceId };
  const scanPath = path.join(home, 'agent');
  const targetPath = path.join(home, 'installed');
  await mkdir(path.join(scanPath, 'skills'), { recursive: true });
  await symlink(path.join(scanPath, 'skills'), targetPath, 'dir');
  const skills = path.join(vault, 'skills');
  const deleted = await makeSkill(skills, 'old');
  const kept = await makeSkill(skills, 'kept');
  await rebuildRegistry(vault);
  await addTarget({ ...options, name: 'codex', targetPath, scanPath });
  for (const skillName of ['old', 'kept']) await installSkill({ ...options, skillName, targets: ['codex'] });
  await applyLinks(options);

  const removed = path.join(targetPath, 'old');
  const repaired = path.join(targetPath, 'kept');
  const unrelated = path.join(scanPath, 'old');
  await rm(deleted, { recursive: true });
  await unlink(repaired);
  await symlink(deleted, repaired, 'dir');
  await symlink('missing', unrelated, 'dir');

  const preview = await runCli(home, ['sync', '--dry-run']);
  assert.ok(preview.stdout.includes(`remove: ${removed}`));
  assert.ok(preview.stdout.includes(`replace symlink: ${repaired}`));
  assert.equal(await readlink(repaired), deleted);
  assert.ok((await lstat(removed)).isSymbolicLink());
  const applied = await runCli(home, ['sync', '--no-pull']);
  assert.ok(applied.stderr.includes(`${unrelated} -> missing`));
  assert.equal(preview.stderr, applied.stderr);
  await assert.rejects(lstat(removed), { code: 'ENOENT' });
  assert.equal(await realpath(repaired), await realpath(kept));
  assert.equal(await readlink(unrelated), 'missing');
});

test('sync identifies and preserves a broken foreign link blocking an assignment', async (t) => {
  const { home, vault, deviceId } = await configuredVault(t);
  const targetPath = path.join(home, 'agent');
  const options = { vaultPath: vault, deviceId };
  await makeSkill(path.join(vault, 'skills'), 'notes');
  await rebuildRegistry(vault);
  await addTarget({ ...options, name: 'codex', targetPath });
  await installSkill({ ...options, skillName: 'notes', targets: ['codex'] });
  await mkdir(targetPath);
  const link = path.join(targetPath, 'notes');
  await symlink('../missing-notes', link, 'dir');
  await assert.rejects(runCli(home, ['sync', '--no-pull']), /unmanaged target path: .*notes \(broken link to .*missing-notes\)/);
  assert.equal(await readlink(link), '../missing-notes');
});

test('scan reports new skills without changing local or vault state', async (t) => {
  const { home, vault, deviceId } = await configuredVault(t);
  const target = path.join(home, '.codex', 'skills');
  await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: target });
  await scanTargets({ vaultPath: vault, deviceId });
  await setTargetAutoImport({
    vaultPath: vault,
    deviceId,
    name: 'codex',
    enabled: true,
  });
  await makeSkill(target, 'new-local', '# New\n');
  const statusBefore = (await git(['status', '--porcelain'], vault)).stdout;

  const { stdout } = await runCli(home, ['scan']);

  assert.match(stdout, /new-local \[codex, local only, new\]/);
  assert.equal((await loadRegistry(vault)).skills['new-local'], undefined);
  assert.equal((await lstat(path.join(target, 'new-local'))).isDirectory(), true);
  assert.equal((await git(['status', '--porcelain'], vault)).stdout, statusBefore);

  const json = await runCli(home, ['scan', '--json']);
  assert.deepEqual(JSON.parse(json.stdout).skills, [{
    name: 'new-local',
    target: 'codex',
    path: 'new-local',
    in_vault: false,
    managed: false,
    new: true,
  }]);

  const synced = await runCli(home, ['sync', '--no-pull']);
  assert.match(synced.stdout, /Auto-adopted new-local from codex/);
  assert.ok((await loadRegistry(vault)).skills['new-local']);
  assert.equal((await lstat(path.join(target, 'new-local'))).isSymbolicLink(), true);
});

test('sync dry-run reports projection changes without applying them', async (t) => {
  const { home, vault, deviceId } = await configuredVault(t);
  const target = path.join(home, '.codex', 'skills');
  await makeSkill(path.join(vault, 'skills'), 'paper-mcp', '# Paper\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: target });
  await installSkill({ vaultPath: vault, deviceId, skillName: 'paper-mcp', targets: ['codex'] });

  const { stdout } = await runCli(home, ['sync', '--dry-run']);

  assert.match(stdout, /create symlink:/);
  await assert.rejects(() => lstat(path.join(target, 'paper-mcp')));
});

test('check validates the vault without rewriting a stale registry', async (t) => {
  const { home, vault } = await configuredVault(t);
  const skill = await makeSkill(path.join(vault, 'skills'), 'paper-mcp', '# First\n');
  await rebuildRegistry(vault);
  await writeFile(path.join(skill, 'SKILL.md'), '# Second\n');
  const registryBefore = await readFile(path.join(vault, 'registry.json'), 'utf8');

  await assert.rejects(
    () => runCli(home, ['check']),
    /Registry hash is stale: paper-mcp/,
  );
  assert.equal(await readFile(path.join(vault, 'registry.json'), 'utf8'), registryBefore);
});

for (const localState of ['available', 'absent', 'invalid']) {
  test(`check, scan and sync preview leave ${localState} private state untouched`, async (t) => {
    const home = await tempDir(t);
    const vault = path.join(home, 'vault');
    const target = path.join(home, 'agent');
    const deviceId = 'test-device';
    const options = { vaultPath: vault, deviceId };
    await seedConfiguredVault(home, vault, deviceId);
    await makeSkill(path.join(vault, 'skills'), 'wanted');
    await rebuildRegistry(vault);
    await addTarget({ ...options, name: 'agent', targetPath: target, autoImport: false });
    await installSkill({ ...options, skillName: 'wanted', targets: ['agent'] });
    await makeSkill(target, 'standalone', '# Preserve me\n');
    await git(['add', '-A'], vault);
    await git(['commit', '-m', 'assigned skill awaiting sync'], vault);

    const privatePath = await gitPrivatePath(vault, 'local', 'devices', deviceId + '.json');
    if (localState === 'absent') await unlink(privatePath);
    if (localState === 'invalid') await writeFile(privatePath, 'invalid json');
    const readPrivate = async () => (await exists(privatePath)) ? readFile(privatePath, 'utf8') : null;
    const before = await readPrivate();
    const head = await git(['rev-parse', 'HEAD'], vault);
    for (const args of [['check'], ['scan', '--json'], ['sync', '--dry-run']]) {
      const command = runCli(home, args);
      if (args[0] === 'check') assert.match((await command).stdout, /Vault check passed/);
      else if (localState === 'absent') await assert.rejects(command, /Local paths for test-device are not initialized/);
      else if (localState === 'invalid') await assert.rejects(command, { code: 1 });
      else if (args[0] === 'scan') assert.deepEqual(JSON.parse((await command).stdout).skills.map((entry) => entry.name), ['standalone']);
      else assert.match((await command).stdout, /create symlink: .*wanted/);

      assert.deepEqual(await git(['rev-parse', 'HEAD'], vault), head);
      assert.equal((await git(['status', '--porcelain'], vault)).stdout, '');
      assert.equal(await readPrivate(), before);
      assert.equal(await exists(path.join(target, 'wanted')), false);
      assert.equal(await readFile(path.join(target, 'standalone', 'SKILL.md'), 'utf8'), '# Preserve me\n');
    }
  });
}

test('matrix shows cross-device assignments and device auto-adoption can be disabled', async (t) => {
  const { home, vault } = await vaultWithTwoDevices(t, 'paper-mcp', '# Paper\n', {
    deviceId: 'macbook', remoteId: 'linux', remoteFolder: 'remote-codex',
  });
  await installSkill({ vaultPath: vault, deviceId: 'linux', skillName: 'paper-mcp', targets: ['codex'] });

  const matrix = await runCli(home, ['matrix']);
  assert.match(matrix.stdout, /Skill\s+\| linux\s+\| macbook/);
  assert.match(matrix.stdout, /paper-mcp\s+\| ✓\s+\| ·/);
  assert.match(matrix.stdout, /Pending sync: linux/);

  const adoption = await runCli(home, ['auto-adopt', 'off']);
  assert.match(adoption.stdout, /Auto-adoption on macbook: off/);
  assert.equal((await loadDevice(vault, 'macbook')).targets.codex.auto_import, false);
});

test('matrix --edit requires an interactive terminal', async (t) => {
  const home = await tempDir(t);
  const vault = path.join(home, '.skillsync', 'repo');
  await mkdir(vault, { recursive: true });
  await seedConfiguredVault(home, vault, 'macbook');

  await assert.rejects(
    () => runCli(home, ['matrix', '--edit']),
    (error) => {
      assert.match(error.stderr, /matrix editor needs an interactive terminal/);
      return true;
    },
  );
});

test('plugins import creates a reusable profile and reports local state', async (t) => {
  const { home, vault } = await configuredVault(t, { deviceId: 'macbook' });
  const bin = path.join(home, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, 'codex'), `#!/bin/sh
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '{"installed":[{"pluginId":"gmail@openai-curated","name":"gmail","marketplaceName":"openai-curated","version":"0.1.7","enabled":true,"authPolicy":"ON_INSTALL"},{"pluginId":"sites@openai-bundled","name":"sites","marketplaceName":"openai-bundled","version":"0.1.34","enabled":true,"authPolicy":"ON_INSTALL"}]}'
  exit 0
fi
exit 1
`, { mode: 0o755 });
  const env = {
    ...cliEnv(home),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  };

  await assert.rejects(
    runCli(home, ['plugins', 'import', '--name', 'shared'], { env }),
    /Non-interactive plugin import requires --plugin/,
  );

  const imported = await runCli(home, ['plugins', 'import', '--name', 'shared', '--auto-adopt'], { env });

  assert.match(imported.stdout, /Imported 1 Codex plugins into shared, assigned it to macbook, and set auto-adopt on/);
  const profilePath = path.join(vault, 'plugins', 'profiles', 'shared.json');
  const profile = JSON.parse(await readFile(profilePath, 'utf8'));
  assert.deepEqual(profile.plugins, ['gmail@openai-curated']);
  assert.equal(profile.auto_adopt, true);
  const status = await runCli(home, ['plugins', 'status'], { env });
  assert.match(status.stdout, /macbook: shared \(applied; 2 installed\)/);
  assert.match(status.stdout, /authentication may be required: gmail@openai-curated \(ON_INSTALL\)/);

  const disabled = await runCli(home, ['plugins', 'auto-adopt', 'shared', 'off'], { env });
  assert.match(disabled.stdout, /Plugin auto-adoption for shared: off/);
  assert.equal(JSON.parse(await readFile(profilePath, 'utf8')).auto_adopt, false);
});

test('plugin status answers from the last listing until Codex changes its plugins', async (t) => {
  const { home, vault } = await configuredVault(t, { checkout: 'vault', deviceId: 'local' });
  const bin = path.join(home, 'bin');
  const calls = path.join(home, 'calls');
  await mkdir(bin);
  await writeFile(path.join(bin, 'codex'), `#!/bin/sh
echo list >> '${calls}'
if [ -d "$CODEX_HOME/plugins/cache/tools/two" ]; then
  echo '{"installed":[{"pluginId":"one@tools"},{"pluginId":"two@tools"}]}'
  exit 0
fi
echo '{"installed":[{"pluginId":"one@tools"}]}'
`, { mode: 0o755 });
  const run = async (...args) => (await runCli(home, args, {
    env: { ...cliEnv(home), CODEX_HOME: path.join(home, '.codex'), PATH: bin + path.delimiter + process.env.PATH },
  })).stdout;
  const listings = async () => (await readFile(calls, 'utf8')).trim().split('\n').length;
  await addTarget({ vaultPath: vault, deviceId: 'local', name: 'codex', targetPath: path.join(home, 'skills') });
  await savePluginProfile({ vaultPath: vault, name: 'shared', plugins: ['one@tools'] });
  await assignPluginProfile({ vaultPath: vault, deviceId: 'local', profile: 'shared' });
  await run('sync', '--no-pull');
  assert.equal(await listings(), 1);
  assert.match(await run('plugins', 'status'), /local: shared \(applied; 1 installed\)/);
  assert.equal(await listings(), 1);

  const report = await loadPluginState(vault, 'local');
  await mkdir(path.join(home, '.codex', 'plugins', 'cache', 'tools', 'two'), { recursive: true });
  const updated = await run('plugins', 'status');
  assert.match(updated, /local: shared \(applied; 2 installed\)/);
  assert.equal(await run('plugins', 'status'), updated);
  assert.equal(await listings(), 2);
  assert.deepEqual(await loadPluginState(vault, 'local'), report);
});

test('plugin status identifies unavailable inspections and scopes reported issues to the assigned profile revision', async (t) => {
  const { home, vault } = await configuredVault(t, { checkout: 'vault', deviceId: 'local' });
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'codex'), `#!/bin/sh
[ -n "$SKILLSYNC_INVENTORY" ] || exit 1
printf '%s\\n' "$SKILLSYNC_INVENTORY"
`, { mode: 0o755 });
  const status = async (inventory = '') => (await runCli(home, ['plugins', 'status'], {
    env: { ...cliEnv(home), PATH: bin + path.delimiter + process.env.PATH, SKILLSYNC_INVENTORY: inventory },
  })).stdout;
  for (const deviceId of ['local', 'remote']) {
    await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: path.join(home, deviceId) });
  }
  const desired = ['working@tools', 'disabled@tools', 'missing@tools'];
  const payload = JSON.stringify({ installed: [{ pluginId: desired[0] }, { pluginId: desired[1], enabled: false }] });
  await savePluginProfile({ vaultPath: vault, name: 'shared', plugins: desired });
  for (const deviceId of ['remote', 'local']) {
    await assignPluginProfile({ vaultPath: vault, deviceId, profile: 'shared' });
  }
  assert.match(await status(), /local: shared \(inspection unavailable; no inventory report\)/);
  for (const deviceId of ['remote', 'local']) {
    await syncPlugins({
      vaultPath: vault, deviceId, commandAvailable: async () => true,
      runCommand: async (_, args) => {
        if (args[1] === 'add') throw new Error('Install failed');
        return { stdout: payload };
      },
    });
  }
  const report = await loadPluginState(vault, 'local');
  // Codex's settings changed after that sync, so its listing no longer counts.
  await mkdir(path.join(home, '.codex'));
  await writeFile(path.join(home, '.codex', 'config.toml'), 'model = "changed"\n');
  const unavailable = await status();
  assert.match(unavailable, /local: shared \(inspection unavailable; 2 installed at last report\)\n  missing at last report: missing@tools\n  disabled at last report: disabled@tools\n  failed at last sync: missing@tools/);
  assert.match(unavailable, /remote: shared \(pending; 2 installed\)\n  missing: missing@tools\n  disabled: disabled@tools/);
  assert.deepEqual(await loadPluginState(vault, 'local'), report);

  await syncPlugins({ vaultPath: vault, deviceId: 'local', commandAvailable: async () => false });
  const live = await status(payload);
  assert.match(live, /local: shared \(pending; 2 installed\)\n  missing: missing@tools/);
  assert.match(live, /  last sync: Codex CLI is not installed/);
  assert.doesNotMatch(live, /  error: Codex CLI is not installed/);
  for (const name of ['shared', 'replacement']) {
    await savePluginProfile({ vaultPath: vault, name, plugins: [desired[0]] });
    await assignPluginProfile({ vaultPath: vault, deviceId: 'remote', profile: name });
    const output = await status(payload);
    assert.match(output, /local: shared \(applied; 2 installed\)/);
    assert.ok(output.includes(`remote: ${name} (pending; 2 installed)`));
    assert.doesNotMatch(output, /missing@tools|disabled@tools/);
  }
});

test('plugins --agent claude manages Claude Code profiles and reports failed installs', async (t) => {
  const { home, vault } = await configuredVault(t, { deviceId: 'macbook' });
  const bin = path.join(home, 'bin');
  const fixtures = path.resolve('test', 'fixtures');
  await mkdir(bin);
  await writeFile(path.join(bin, 'claude'), `#!/bin/sh
if [ "$1 $2 $3" = "plugin list --json" ]; then cat '${fixtures}/claude-plugin-list.json'; exit 0; fi
if [ "$1 $2 $3 $4" = "plugin marketplace list --json" ]; then cat '${fixtures}/claude-marketplace-list.json'; exit 0; fi
if [ "$1 $2" = "plugin install" ]; then echo 'install failed: TOKEN-123' >&2; exit 1; fi
if [ "$1 $2 $3" = "plugin update vercel@anthropic-plugin-directory" ]; then exit 1; fi
exit 0
`, { mode: 0o755 });
  await writeFile(path.join(bin, 'codex'), `#!/bin/sh
printf '%s\\n' '{"installed":[]}'
`, { mode: 0o755 });
  const pathEnv = { PATH: [bin, process.env.PATH].join(path.delimiter) };
  const otherClaude = path.join(home, 'outside-claude-config');
  await mkdir(path.join(otherClaude, 'plugins'), { recursive: true });
  await writeJson(path.join(otherClaude, 'plugins', 'known_marketplaces.json'), {
    hyperframes: { source: { sparsePaths: ['unrelated'] } },
  });
  const importArgs = ['plugins', 'import', '--agent', 'claude', '--name', 'shared'];
  await assert.rejects(runCli(home, [...importArgs, '--plugin', 'hyperframes@hyperframes'], {
    env: cliEnv(home, { ...pathEnv, CLAUDE_CONFIG_DIR: otherClaude }),
  }), /Plugins are not enabled user-managed installs on this device: hyperframes@hyperframes/);

  const previousClaude = process.env.CLAUDE_CONFIG_DIR;
  let importResult;
  try {
    process.env.CLAUDE_CONFIG_DIR = otherClaude;
    importResult = runCli(home, [...importArgs, '--auto-adopt'], { env: cliEnv(home, pathEnv) });
  } finally {
    if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaude;
  }
  const imported = await importResult;
  const skillsync = (...args) => runCli(home, args, {
    cwd: path.resolve('.'),
    env: cliEnv(home, { ...pathEnv, CLAUDE_CONFIG_DIR: path.join(home, '.claude') }),
  });
  const cli = (...args) => skillsync('plugins', ...args);
  const shown = await cli('show', '--agent', 'claude', 'shared');
  const claudeStatus = await cli('status', '--agent', 'claude');
  const codexStatus = await cli('status');

  assert.equal(imported.stdout, 'Imported 3 Claude Code plugins into shared, assigned it to macbook, and set auto-adopt on.\n');
  assert.equal(shown.stdout, [
    'shared (3 plugins; auto-adopt on)',
    '- hyperframes@hyperframes (from heygen-com/hyperframes)',
    '- remotion@anthropic-plugin-directory',
    '- vercel@anthropic-plugin-directory',
    '',
  ].join('\n'));
  assert.match(claudeStatus.stdout, /^Claude Code plugin profiles:\n- shared: 3 plugins \(auto-adopt on\)\nDevices:\n- macbook: shared \(applied; 3 installed\)\n$/);
  assert.equal(codexStatus.stdout, 'Codex plugin profiles:\n- none\nDevices:\n- macbook: unmanaged (observed only; 0 installed)\n');
  assert.equal(await exists(path.join(vault, 'plugins', 'profiles')), false);

  const stripe = 'stripe@anthropic-plugin-directory';
  await savePluginProfile({
    vaultPath: vault,
    name: 'shared',
    plugins: [stripe],
    marketplaces: { hyperframes: 'heygen-com/hyperframes' },
    autoAdopt: true,
    agent: 'claude',
  });
  const synced = await skillsync('sync');
  const failedStatus = await cli('status', '--agent', 'claude');
  const removed = await cli('remove', stripe, '--agent', 'claude');
  const repaired = await cli('status', '--agent', 'claude');

  const reason = 'install or authenticate it from Claude Code /plugin';
  assert.match(synced.stderr, new RegExp(`Claude Code plugins: Could not install ${stripe}; ${reason}`));
  assert.match(synced.stderr, /Claude Code plugins: Could not update vercel@anthropic-plugin-directory; update it from Claude Code \/plugin/);
  assert.doesNotMatch(synced.stderr + synced.stdout, /TOKEN-123/);
  assert.match(failedStatus.stdout, new RegExp(`macbook: shared \\(pending; 3 installed\\)\n  missing: ${stripe}\n  failed: ${stripe} \\(${reason}\\)\n`));
  assert.equal(removed.stdout, `Removed ${stripe} from Claude Code plugin profile shared. Devices will no longer install it.\n`);
  assert.match(repaired.stdout, /- shared: 3 plugins \(auto-adopt on\)\n  removed: stripe@anthropic-plugin-directory\n/);
  assert.match(repaired.stdout, /macbook: shared \(applied; 3 installed\)\n  error: Could not update vercel@anthropic-plugin-directory/);

  // When the update step itself breaks, status still says so.
  const updateRoot = await gitPrivatePath(vault, 'plugins', 'claude-update');
  await rm(updateRoot, { recursive: true });
  await writeFile(updateRoot, 'not a directory');
  await skillsync('sync');
  assert.match((await cli('status', '--agent', 'claude')).stdout, /  error: Could not run the daily plugin update/);
  assert.match((await cli('show', 'shared', '--agent', 'claude')).stdout, /\nremoved: stripe@anthropic-plugin-directory\n$/);

  // Reinstalling doesn't undo a removal; importing the plugin again does.
  await cli('remove', 'hyperframes@hyperframes', '--agent', 'claude');
  assert.match((await cli('show', 'shared', '--agent', 'claude')).stdout, /removed: hyperframes@hyperframes, stripe@anthropic-plugin-directory\n$/);
  await cli('import', '--agent', 'claude', '--name', 'shared', '--auto-adopt');
  const restored = await cli('show', 'shared', '--agent', 'claude');
  assert.match(restored.stdout, /- hyperframes@hyperframes \(from heygen-com\/hyperframes\)\n/);
  assert.match(restored.stdout, /\nremoved: stripe@anthropic-plugin-directory\n$/);
});

for (const scenario of [
  {
    name: 'disabled plugins stay pending without being enabled or reinstalled',
    installed: [{ pluginId: 'gmail@openai-curated', enabled: false }],
    details: [/disabled: gmail@openai-curated/],
  },
  {
    name: 'failed installations report missing plugins and actionable errors',
    installed: [],
    details: [
      /missing: gmail@openai-curated/,
      /error: Could not install gmail@openai-curated; install or authenticate it from Codex \/plugins/,
    ],
  },
  {
    name: 'unavailable inspection does not reuse a previously applied report',
    unavailable: true,
    installed: [{ pluginId: 'gmail@openai-curated', enabled: true }],
    details: [/error: Could not inspect Codex plugins on this device/],
  },
  {
    name: 'enabled installed plugins are applied',
    installed: [{ pluginId: 'gmail@openai-curated', enabled: true }],
    applied: true,
  },
  {
    name: 'remote assignments remain queued',
    installed: [],
    remote: true,
  },
]) {
  test(`plugins use: ${scenario.name}`, async (t) => {
    const { home, vault } = await configuredVault(t, { deviceId: 'macbook' });
    const bin = path.join(home, 'bin');
    const callsPath = path.join(home, 'codex-calls');
    const deviceId = scenario.remote ? 'linux' : 'macbook';
    await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: path.join(home, 'skills') });
    await savePluginProfile({ vaultPath: vault, name: 'shared', plugins: ['gmail@openai-curated'] });
    if (scenario.unavailable) {
      await assignPluginProfile({ vaultPath: vault, deviceId, profile: 'shared' });
      await syncPlugins({
        vaultPath: vault,
        deviceId,
        commandAvailable: async () => true,
        runCommand: async () => ({ stdout: JSON.stringify({ installed: scenario.installed }) }),
      });
    }
    const previousState = await loadPluginState(vault, deviceId);
    await mkdir(bin);
    await writeFile(path.join(bin, 'codex'), `#!/bin/sh
printf '%s\\n' "$*" >> "$SKILLSYNC_TEST_CODEX_CALLS"
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ "$SKILLSYNC_TEST_CODEX_UNAVAILABLE" != "true" ]; then
  printf '%s\\n' "$SKILLSYNC_TEST_PLUGINS"
  exit 0
fi
printf '%s\\n' 'OAuth test failure SECRET-123' >&2
exit 1
`, { mode: 0o755 });

    const { stdout } = await runCli(home, [
      'plugins', 'use', 'shared', '--device', deviceId,
    ], {
      cwd: path.resolve('.'),
      env: {
        ...cliEnv(home),
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        SKILLSYNC_TEST_CODEX_CALLS: callsPath,
        SKILLSYNC_TEST_CODEX_UNAVAILABLE: String(Boolean(scenario.unavailable)),
        SKILLSYNC_TEST_PLUGINS: JSON.stringify({ installed: scenario.installed }),
      },
    });

    assert.equal((await loadPluginAssignment(vault, deviceId)).profile, 'shared');
    if (scenario.remote) {
      assert.match(stdout, /Assigned Codex plugin profile shared to linux; it will apply on that device's next sync/);
      assert.doesNotMatch(stdout, /Applied|pending|Start a new Codex session/);
      assert.equal(await loadPluginState(vault, deviceId), null);
      assert.equal(await exists(callsPath), false);
      return;
    }
    if (scenario.applied) {
      assert.match(stdout, /Applied Codex plugin profile shared on macbook\. Start a new Codex session/);
      assert.equal((await loadPluginState(vault, deviceId)).applied_profile, 'shared');
      return;
    }
    assert.match(stdout, /Codex plugin profile shared is pending on macbook/);
    assert.match(stdout, /skillsync sync/);
    assert.doesNotMatch(stdout, /Applied|Start a new Codex session|SECRET-123/);
    for (const detail of scenario.details) assert.match(stdout, detail);
    if (scenario.unavailable) {
      assert.equal(previousState.applied_profile, 'shared');
      assert.deepEqual(await loadPluginState(vault, deviceId), previousState);
      return;
    }
    const state = await loadPluginState(vault, deviceId);
    assert.equal(state.applied_profile, null);
    if (scenario.installed.length) {
      assert.deepEqual(state.disabled, ['gmail@openai-curated']);
      assert.equal(await readFile(callsPath, 'utf8'), 'plugin list --json\n');
    }
  });
}

for (const canonicalExists of [false, true]) {
  test(`a misplaced shared profile survives check, status and cleanup with canonical profile ${canonicalExists ? 'present' : 'absent'}`, async (t) => {
    const home = await tempDir(t);
    const vault = path.join(home, 'vault');
    await seedConfiguredVault(home, vault);
    await ensureVault(vault);
    const canonical = path.join(vault, 'globals', 'AGENTS.md');
    const namedDirectory = path.join(vault, 'globals', 'agents');
    const misplaced = path.join(namedDirectory, 'shared.md');
    await mkdir(namedDirectory, { recursive: true });
    await writeFile(misplaced, '# Manually written\n');
    if (canonicalExists) await writeFile(canonical, '# Original shared\n');

    for (const run of [
      () => runCli(home, ['check']),
      () => runCli(home, ['instructions', 'status']),
      () => runCli(home, ['sync', '--no-pull']),
      () => sweepUnusedGlobalInstructionProfiles(vault),
    ]) {
      await assert.rejects(run, (error) => {
        assert.match(error.message, /globals\/agents\/shared\.md/);
        assert.match(error.message, /globals\/AGENTS\.md/);
        return true;
      });
      assert.equal(await readFile(misplaced, 'utf8'), '# Manually written\n');
      if (canonicalExists) assert.equal(await readFile(canonical, 'utf8'), '# Original shared\n');
      else await assert.rejects(readFile(canonical), { code: 'ENOENT' });
    }

    const repaired = canonicalExists ? path.join(namedDirectory, 'team.md') : canonical;
    await rename(misplaced, repaired);
    await setGlobalInstructionsProfile({ vaultPath: vault, deviceId: 'reader', profile: 'shared' });
    if (canonicalExists) {
      await setGlobalInstructionsProfile({ vaultPath: vault, deviceId: 'writer', profile: 'team' });
    }
    await runCli(home, ['check']);
    const { stdout } = await runCli(home, ['instructions', 'status']);
    assert.match(stdout, /^- shared: .* \[reader\]$/m);
    if (canonicalExists) {
      assert.match(stdout, /^- team: .* \[writer\]$/m);
      assert.equal(await readFile(canonical, 'utf8'), '# Original shared\n');
    }
    assert.equal(await readFile(repaired, 'utf8'), '# Manually written\n');
  });
}

test('instructions enable adopts the global AGENTS.md and disable leaves a local copy', async (t) => {
  const home = await tempDir(t);
  const vault = path.join(home, '.skillsync', 'repo');
  const destination = path.join(home, '.codex', 'AGENTS.md');
  const grok = path.join(home, 'agent-data', 'AGENTS.md');
  await mkdir(vault, { recursive: true });
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, '# Shared instructions\n');
  await seedConfiguredVault(home, vault, 'macbook');

  const enabled = await runCli(home, ['instructions', 'enable', '--from-local']);
  assert.match(enabled.stdout, /Global AGENTS\.md profile enabled: macbook/);
  assert.match(enabled.stdout, /Preserved previous local path/);
  assert.equal((await lstat(destination)).isSymbolicLink(), true);
  assert.equal(
    await readFile(path.join(vault, 'globals', 'agents', 'macbook.md'), 'utf8'),
    '# Shared instructions\n',
  );

  await runCli(home, ['instructions', 'link', '~/agent-data/AGENTS.md']);
  assert.equal((await lstat(grok)).isSymbolicLink(), true);
  assert.equal(await readFile(grok, 'utf8'), '# Shared instructions\n');

  const status = await runCli(home, ['instructions', 'status']);
  assert.match(status.stdout, /macbook: macbook \(synced\)/);
  assert.match(status.stdout, /grok: ~\/agent-data\/AGENTS\.md \(profile macbook\)/);

  const disabled = await runCli(home, ['instructions', 'disable']);
  assert.match(disabled.stdout, /Standalone local copies remain/);
  assert.equal((await lstat(destination)).isFile(), true);
  assert.equal(await readFile(destination, 'utf8'), '# Shared instructions\n');
  assert.equal((await lstat(grok)).isFile(), true);
  assert.equal(await readFile(grok, 'utf8'), '# Shared instructions\n');
});

for (const provider of ['codex', 'cursor']) {
  for (const replacement of ['file', 'symlink']) {
    test(`sync preserves a replacement ${provider} ${replacement} and --use-vault backs it up`, async (t) => {
      const home = await tempDir(t);
      const vault = path.join(home, '.skillsync', 'repo');
      const source = path.join(home, 'AGENTS.md');
      const destination = provider === 'cursor'
        ? path.join(home, '.cursor', 'rules', 'skillsync.mdc')
        : path.join(home, '.codex', 'AGENTS.md');
      await seedConfiguredVault(home, vault);
      await writeFile(source, '# Shared instructions\n');
      await runCli(home, ['instructions', 'import', '--name', 'shared', '--from', source, '--to', destination]);
      await unlink(destination);
      const external = path.join(home, 'local-rules.md');
      const link = path.relative(path.dirname(destination), external);
      if (replacement === 'symlink') {
        await writeFile(external, '# Local replacement\n');
        await symlink(link, destination);
      } else {
        await writeFile(destination, '# Local replacement\n');
      }

      await assert.rejects(() => runCli(home, ['sync', '--no-pull']), (error) => {
        assert.match(error.stderr, /Refusing to overwrite unmanaged global instructions/);
        return true;
      });
      assert.equal(await readFile(destination, 'utf8'), '# Local replacement\n');

      const recovered = await runCli(home, [
        'instructions', 'enable', '--profile', 'shared', '--path', destination, '--use-vault',
      ]);
      const backup = recovered.stdout.match(/Preserved previous local path: (.+)/)?.[1];
      assert.ok(backup);
      assert.equal(await readFile(backup, 'utf8'), '# Local replacement\n');
      if (replacement === 'symlink') {
        assert.equal(await readlink(backup), link);
        assert.equal(await readFile(external, 'utf8'), '# Local replacement\n');
      }
      assert.equal((await lstat(destination)).isSymbolicLink(), true);
      assert.equal(await readFile(path.join(vault, 'globals', 'AGENTS.md'), 'utf8'), '# Shared instructions\n');
      const content = await readFile(destination, 'utf8');
      if (provider === 'cursor') assert.match(content, /alwaysApply: true\n---\n# Shared instructions\n$/);
      if (provider === 'codex') assert.equal(content, '# Shared instructions\n');
    });
  }
}

test('Cursor CLI instructions enable from an existing profile and remain stable during status checks', async (t) => {
  const home = await tempDir(t);
  const vault = path.join(home, '.skillsync', 'repo');
  const codex = path.join(home, '.codex', 'AGENTS.md');
  const cursor = path.join(home, '.cursor', 'rules', 'skillsync.mdc');
  await mkdir(vault, { recursive: true });
  await mkdir(path.dirname(codex), { recursive: true });
  await writeFile(codex, '# Shared instructions\n');
  await seedConfiguredVault(home, vault, 'macbook');
  const instructions = (args) => runCli(home, ['instructions', ...args]);

  await instructions(['import', '--name', 'macbook', '--from', codex]);
  const enabled = await instructions([
    'enable', '--profile', 'macbook', '--path', '~/.cursor/rules/skillsync.mdc',
  ]);
  assert.match(enabled.stdout, /Global AGENTS\.md profile enabled: macbook/);
  assert.equal((await lstat(cursor)).isSymbolicLink(), true);
  assert.match(await readFile(cursor, 'utf8'), /alwaysApply: true\n---\n# Shared instructions\n$/);

  const before = (await git(['rev-parse', 'HEAD'], vault)).stdout;
  const status = await instructions(['status']);
  assert.match(status.stdout, /cursor: ~\/\.cursor\/rules\/skillsync\.mdc \(profile macbook\)/);
  assert.equal((await git(['rev-parse', 'HEAD'], vault)).stdout, before);

  await instructions(['disable']);
  assert.equal((await lstat(cursor)).isFile(), true);
  assert.match(await readFile(cursor, 'utf8'), /alwaysApply: true\n---\n# Shared instructions\n$/);
});

for (const sourceFlag of ['--from', '--path']) test(`explicit OpenCode import with ${sourceFlag} preserves Codex until linked`, async (t) => {
  const root = await tempDir(t);
  const home = path.join(root, 'home');
  const vault = path.join(home, '.skillsync', 'repo');
  const codex = path.join(home, '.codex', 'AGENTS.md');
  const opencode = path.join(home, '.config', 'opencode', 'AGENTS.md');
  const shared = path.join(vault, 'globals', 'AGENTS.md');
  await mkdir(path.dirname(shared), { recursive: true });
  await mkdir(path.dirname(codex), { recursive: true });
  await mkdir(path.dirname(opencode), { recursive: true });
  await mkdir(path.join(vault, 'devices'), { recursive: true });
  await mkdir(path.join(vault, 'state'), { recursive: true });
  await writeFile(shared, '# Existing Codex\n');
  await symlink(path.relative(path.dirname(codex), shared), codex, 'file');
  await writeFile(opencode, '# Mac OpenCode\n');
  await writeFile(path.join(vault, 'devices', 'macbook.json'), `${JSON.stringify({
    version: 1,
    device_id: 'macbook',
    generation: 0,
    installed: {},
    global_installed: [],
  }, null, 2)}\n`);
  await writeFile(path.join(vault, 'state', 'macbook.json'), `${JSON.stringify({
    version: 1,
    device_id: 'macbook',
    display_name: 'macbook',
    applied_generation: 0,
    targets: {},
    detected: {},
    instructions: {
      agents: {
        path: codex,
        enabled: true,
      },
    },
  }, null, 2)}\n`);
  await seedConfiguredVault(home, vault, 'macbook');

  const imported = await runCli(home, ['instructions', 'import', '--name', 'macbook', sourceFlag, opencode]);
  assert.match(imported.stdout, /Imported global instructions profile: macbook/);
  assert.match(imported.stdout, /Preserved previous local path/);
  const profile = path.join(vault, 'globals', 'agents', 'macbook.md');
  assert.equal(await readFile(profile, 'utf8'), '# Mac OpenCode\n');
  assert.equal(path.resolve(path.dirname(opencode), await readlink(opencode)), profile);
  assert.equal((await lstat(codex)).isFile(), true);
  assert.equal(await readFile(codex, 'utf8'), '# Existing Codex\n');

  const linked = await runCli(home, ['instructions', 'link', codex]);
  assert.match(linked.stdout, /Linked .*AGENTS\.md to profile macbook/);
  assert.equal(path.resolve(path.dirname(opencode), await readlink(opencode)), profile);
  assert.equal(path.resolve(path.dirname(codex), await readlink(codex)), profile);

  for (const inheritedConfig of [path.join(root, 'desktop-config'), path.join(home, 'alternate config')]) {
    const inheritedOpenCode = path.join(inheritedConfig, 'opencode', 'AGENTS.md');
    const inheritedContent = Buffer.from('# Unrelated OpenCode instructions\n');
    await mkdir(path.dirname(inheritedOpenCode), { recursive: true });
    await writeFile(inheritedOpenCode, inheritedContent);

    // runCli snapshots the environment when it starts the child.
    const previousConfig = process.env.XDG_CONFIG_HOME;
    let pendingStatus;
    try {
      process.env.XDG_CONFIG_HOME = inheritedConfig;
      pendingStatus = runCli(home, ['instructions', 'status']);
    } finally {
      if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousConfig;
    }
    const { stdout } = await pendingStatus;

    assert.match(stdout, /codex: ~\/\.codex\/AGENTS\.md \(profile macbook\)/);
    assert.ok(stdout.includes(`opencode: ${opencode} (profile macbook)`), stdout);
    assert.ok(!stdout.includes(inheritedOpenCode), stdout);
    assert.ok((await lstat(inheritedOpenCode)).isFile());
    assert.deepEqual(await readFile(inheritedOpenCode), inheritedContent);
  }
});

for (const [repairConfig, suffix] of [
  [null, ''], ['json', ' after a configuration error'], ['worktree', ' after a wrong checkout path'],
]) {
  test(`daemon follows saved vault and device changes${suffix}`, { timeout: 60000 }, async (t) => {
    const home = await tempDir(t);
    const first = path.join(home, 'first');
    const second = path.join(home, 'second');
    await seedConfiguredVault(home, first);
    await makeSkill(path.join(first, 'skills'), 'demo');
    await rebuildRegistry(first);
    await addTarget({ vaultPath: first, deviceId: 'test-device', name: 'codex', targetPath: path.join(home, 'first-target'), autoImport: false });
    await installSkill({ vaultPath: first, deviceId: 'test-device', skillName: 'demo', targets: ['codex'] });
    await git(['add', '-A'], first);
    await git(['commit', '-m', 'first device'], first);
    await git(['push'], first);
    await git(['clone', '--branch', 'main', path.join(home, '.skillsync', 'test-remote.git'), second]);
    const nextTarget = path.join(home, 'second-target');
    await addTarget({ vaultPath: second, deviceId: 'next-device', name: 'codex', targetPath: nextTarget, autoImport: false });
    await installSkill({ vaultPath: second, deviceId: 'next-device', skillName: 'demo', targets: ['codex'] });
    await git(['add', '-A'], second);
    await git(['commit', '-m', 'second device'], second);
    await git(['push'], second);
    const configPath = path.join(home, '.config', 'skillsync', 'config.json');
    const nextConfig = { version: 1, repoPath: second, deviceId: 'next-device' };
    const misplacedVault = path.join(home, 'redirected checkout');
    if (repairConfig === 'worktree') {
      await mkdir(misplacedVault);
      const { stdout: gitDir } = await git(['rev-parse', '--absolute-git-dir'], second);
      await git(['config', 'core.worktree', second], second);
      await writeFile(path.join(misplacedVault, '.git'), `gitdir: ${gitDir}`);
    }
    // Restart from a fully synchronized checkout. The first idle tick must leave both Git heads alone.
    await runCli(home, ['sync']);
    const beforeRestart = (await git(['rev-parse', 'HEAD'], first)).stdout;
    const remote = path.join(home, '.skillsync', 'test-remote.git');
    const { desired_generation: nextGeneration } = await loadLocalDevice(second, 'next-device');
    // Keep success and failure lines in the order the daemon emits them.
    const child = spawn('/bin/sh', ['-c', 'exec "$@" 2>&1', 'skillsync-daemon',
      process.execPath, cliPath, 'daemon', '--interval', '0.2',
    ], { env: cliEnv(home), timeout: 45000, stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    let phase = 'initial';
    let invalidCycles = 0;
    let verified = false;
    const lines = [];
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        lines.push(line);
        const synced = line.endsWith('] synced');
        if (phase === 'invalid') {
          // An old-config cycle can finish while the fixture is switching configs.
          if (synced) {
            assert.equal(invalidCycles, 0, 'invalid configuration must prevent successful syncs until repaired');
            continue;
          }
          if (!line.includes('] sync failed:')) continue;
          assert.match(line, repairConfig === 'json' ? /Cannot read SkillSync config/ : /Vault path must be the Git worktree root/);
          if (repairConfig === 'worktree') {
            assert.equal(await exists(path.join(misplacedVault, 'vault.json')), false);
            assert.equal((await git(['rev-parse', 'main'], remote)).stdout, beforeRestart);
          }
          if (++invalidCycles < 2) continue;
          await writeJson(configPath, nextConfig);
          phase = 'changed';
          continue;
        }
        if (!synced) continue;
        if (phase === 'initial') {
          assert.equal((await git(['rev-parse', 'HEAD'], first)).stdout, beforeRestart);
          assert.equal((await git(['rev-parse', 'main'], remote)).stdout, beforeRestart);
          assert.equal(await readFile(path.join(home, 'first-target', 'demo', 'SKILL.md'), 'utf8'), '# Skill\n');
          if (repairConfig === 'json') await writeFile(configPath, '{');
          else if (repairConfig === 'worktree') await writeJson(configPath, { ...nextConfig, repoPath: misplacedVault });
          else await writeJson(configPath, nextConfig);
          phase = repairConfig ? 'invalid' : 'changed';
          continue;
        }
        const { stdout: published } = await git(['show', 'main:state/next-device.json'], remote);
        if (JSON.parse(published).applied_generation !== nextGeneration) continue;
        assert.equal(await readFile(path.join(nextTarget, 'demo', 'SKILL.md'), 'utf8'), '# Skill\n');
        verified = true;
        break;
      }
      assert.ok(verified, lines.join('\n'));
    } finally {
      child.kill('SIGTERM');
      await closed;
    }
  });
}

test('daemon accepts positive intervals up to the Node timer limit before loading a vault', async (t) => {
  const home = await tempDir(t);
  for (const ms of [0, 1, ...[-2, -1, 0, 1, 2].map((offset) => 2 ** 31 - 1 + offset), 1e308]) {
    const expected = ms === 0 ? /must be a positive number/ :
      ms >= 2 ** 31 ? /must not exceed 2147483\.647 seconds/ : /SkillSync is not set up/;
    await assert.rejects(runCli(home, ['daemon', '--interval', String(ms / 1000)], { timeout: 5000 }), expected, `${ms}ms`);
  }
});

for (const scenario of [
  { name: 'Claude is already linked', claude: true, cursor: false },
  { name: 'Cursor is already linked', claude: false, cursor: true },
  { name: 'every suggested provider is already linked', claude: true, cursor: true, allLinked: true },
]) {
  test(`instruction settings suggest another path when ${scenario.name}`, async (t) => {
    const { home, vault } = await configuredVault(t, { checkout: 'vault' });
    await ensureVault(vault);
    const configHome = path.join(home, 'custom config');
    const opencode = path.join(configHome, 'opencode', 'AGENTS.md');
    const paths = [path.join(home, '.codex', 'AGENTS.md'), path.join(home, '.claude', 'CLAUDE.md'),
      path.join(home, '.cursor', 'rules', 'skillsync.mdc'), ...(scenario.allLinked ? [opencode] : [])];
    await writeJson(await gitPrivatePath(vault, 'local', 'devices', 'test-device.json'), {
      version: 2, device_id: 'test-device', targets: {}, detected: {}, instructions: { paths, auto_paths: [] },
    });
    await writeJson(path.join(vault, 'devices', 'test-device.json'), {
      version: 1, device_id: 'test-device', generation: 0, installed: {}, global_installed: [],
    });
    await writeJson(path.join(vault, 'state', 'test-device.json'), {
      version: 1, device_id: 'test-device', instructions: { version: 1, agents: { applied_profile: 'shared' } },
    });
    await writeJson(path.join(vault, 'globals', 'assignments', 'test-device.json'), {
      version: 1, device_id: 'test-device', profile: 'shared',
    });
    await writeFile(path.join(vault, 'globals', 'AGENTS.md'), '# Shared\n');
    const bin = path.join(home, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'sh'), `#!/bin/sh
if [ "$2" = 'command -v claude' ]; then [ "$SKILLSYNC_TEST_CLAUDE" = true ]; exit $?; fi
if [ "$2" = 'command -v agent' ]; then [ "$SKILLSYNC_TEST_CURSOR" = true ]; exit $?; fi
exec /bin/sh "$@"
`);
    await chmod(path.join(bin, 'sh'), 0o755);
    const preload = await writePromptPreload(home, `export async function select({message}) {
  const actions = {'SkillSync':'settings','Settings':'toggle-instructions','Global AGENTS.md profiles':'link'};
  if (!actions[message]) throw Error('Unexpected prompt: ' + message);
  return actions[message];
}
export async function input(options) { console.log(JSON.stringify({default:options.default})); throw Error('SKILLSYNC_CAPTURED_DEFAULT'); }
export async function confirm() { throw Error('Unexpected confirmation'); }
export async function checkbox() { throw Error('Unexpected checkbox'); }
`);

    await assert.rejects(() => runCli(home, [], {
      nodeArgs: ['--import', preload],
      env: { ...cliEnv(home), XDG_CONFIG_HOME: configHome, PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        SKILLSYNC_TEST_CLAUDE: String(scenario.claude), SKILLSYNC_TEST_CURSOR: String(scenario.cursor) },
      timeout: 5000,
    }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /SKILLSYNC_CAPTURED_DEFAULT/);
      assert.equal(JSON.parse(error.stdout.trim()).default, scenario.allLinked ? undefined : opencode);
      return true;
    });
  });
}

test('doctor succeeds exactly when the tools, authentication and vault all pass', async (t) => {
  const { home, vault } = await configuredVault(t, { checkout: 'vault' });
  await ensureVault(vault);
  const shellBin = path.join(home, 'shell-bin');
  const gitBin = path.join(home, 'git-bin');
  const ghBin = path.join(home, 'gh-bin');
  for (const bin of [shellBin, gitBin, ghBin]) await mkdir(bin);
  await symlink('/bin/sh', path.join(shellBin, 'sh'));
  const realGit = (await execFileAsync('/bin/sh', ['-c', 'command -v git'])).stdout.trim();
  await symlink(realGit, path.join(gitBin, 'git'));
  await writeFile(path.join(ghBin, 'gh'), '#!/bin/sh\n[ "$1 $2" = "auth status" ] && [ "$AUTH" = ok ]\n', { mode: 0o755 });

  for (const validVault of [true, false]) {
    if (!validVault) await writeFile(path.join(vault, 'registry.json'), '{');
    for (const gitAvailable of [true, false]) {
      for (const ghState of ['ok', 'signed-out', 'missing']) {
        const bins = [shellBin];
        if (gitAvailable) bins.push(gitBin);
        if (ghState !== 'missing') bins.push(ghBin);
        const env = { ...cliEnv(home), PATH: bins.join(path.delimiter), AUTH: ghState };
        const result = await runCli(home, ['doctor'], { env }).catch((error) => error);
        const healthy = validVault && gitAvailable && ghState === 'ok';
        assert.equal(result.code ?? 0, healthy ? 0 : 1, JSON.stringify({ validVault, gitAvailable, ghState }));
        assert.match(result.stdout, healthy ? /✓ vault checked/ : /✗/);

        if (validVault && (!gitAvailable || ghState !== 'ok')) {
          const expected = !gitAvailable ? /git is required/ :
            ghState === 'missing' ? /gh CLI is required/ : /gh is not authenticated/;
          for (const command of [['connect', 'owner/vault'], ['setup', '--repo', 'owner/vault', '--yes']]) {
            await assert.rejects(runCli(home, command, { env }), expected);
          }
        }
      }
    }
  }
});
