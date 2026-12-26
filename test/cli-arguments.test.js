import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { cliEnv, runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, applyLinks, devicePath, installSkill, loadDevice, loadLocalDevice, setTargetAutoImport } from '../src/core/device.js';
import { exists } from '../src/core/fs.js';
import { git } from '../src/core/git.js';
import { globalInstructionsVaultPath } from '../src/core/instructions.js';
import { savePluginProfile } from '../src/core/plugins.js';
import { rebuildRegistry } from '../src/core/registry.js';

// A vault with a pending edit, a local and a remote device, a plugin profile,
// a pack, an instructions profile, and stubs that record service manager calls.
async function fixture(t) {
  const home = await tempDir(t, 'skillsync-cli-arguments-');
  const vault = path.join(home, 'vault');
  const remote = path.join(home, 'remote.git');
  const bin = path.join(home, 'bin');
  const serviceLog = path.join(home, 'service.log');
  const instructions = path.join(home, '.codex', 'AGENTS.md');
  await mkdir(bin);
  for (const name of ['systemctl', 'launchctl']) {
    await writeFile(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${serviceLog}"\n`, { mode: 0o755 });
  }
  await writeFile(path.join(bin, 'codex'), `#!/bin/sh
if [ "$1 $2" = "plugin list" ]; then echo '{"installed":[{"pluginId":"demo@test","enabled":true}]}'; exit 0; fi
exit 1
`, { mode: 0o755 });

  await initGitVault(vault, remote);
  await mkdir(path.join(vault, 'skills', 'demo'), { recursive: true });
  await writeFile(path.join(vault, 'skills', 'demo', 'SKILL.md'), '# Demo\n');
  await rebuildRegistry(vault);
  for (const deviceId of ['local', 'remote']) {
    await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: path.join(home, deviceId, 'codex'), autoImport: false });
    await installSkill({ vaultPath: vault, deviceId, skillName: 'demo', targets: ['codex'] });
  }
  await applyLinks({ vaultPath: vault, deviceId: 'local' });
  await savePluginProfile({ vaultPath: vault, name: 'shared', plugins: ['demo@test'] });
  await mkdir(path.join(vault, 'packs'));
  await writeFile(path.join(vault, 'packs', 'demo.json'), JSON.stringify({ name: 'demo', skills: ['demo'] }));
  await publishGitVault(vault, remote, 'seed');
  await writeCliConfig(home, vault, 'local');
  await mkdir(path.dirname(instructions), { recursive: true });
  await writeFile(instructions, '# Instructions\n');
  await mkdir(path.join(home, 'new-source'));
  await writeFile(path.join(home, 'new-source', 'SKILL.md'), '# New\n');
  await mkdir(path.join(home, '.config', 'opencode', 'skills', 'imported'), { recursive: true });
  await writeFile(path.join(home, '.config', 'opencode', 'skills', 'imported', 'SKILL.md'), '# Imported\n');

  const run = (args, nodeArgs = []) => runCli(home, args, {
    nodeArgs,
    cwd: home,
    env: cliEnv(home, { PATH: `${bin}${path.delimiter}${process.env.PATH}` }),
    timeout: 60000,
  });
  await run(['instructions', 'import', '--name', 'shared', '--from', instructions, '--to', instructions]);
  await writeFile(path.join(vault, 'skills', 'demo', 'SKILL.md'), '# Pending edit\n');

  const snapshot = async () => ({
    head: (await git(['rev-parse', 'HEAD'], vault)).stdout,
    remote: (await git(['rev-parse', 'main'], remote)).stdout,
    status: (await git(['status', '--porcelain'], vault)).stdout,
    device: await readFile(devicePath(vault, 'local'), 'utf8'),
    config: await readFile(path.join(home, '.config', 'skillsync', 'config.json'), 'utf8'),
    serviceCalls: await exists(serviceLog),
    unit: await exists(path.join(home, '.config', 'systemd', 'user', 'skillsync.service')),
  });
  return { home, vault, run, snapshot };
}

const exitCode = (promise) => promise.then(() => 0, (error) => error.code);

const instructionOperands = { use: ['shared'], 'use-device': ['local'], link: ['AGENTS.md'], unlink: ['.codex/AGENTS.md'] };
const pluginOperands = {
  show: ['shared'],
  import: ['--name', 'another', '--plugin', 'demo@test'],
  use: ['shared'],
  'auto-adopt': ['shared', 'off'],
};

// Invalid invocations that need no vault state to reject.
const invalid = [
  ...['ui', 'setup', 'status', 'list', 'installed', 'matrix', 'instructions', 'agents', 'plugin', 'plugins', 'device',
    'devices', 'groups', 'pack', 'packs', 'target', 'auto-adopt', 'policy', 'sync', 'scan', 'check', 'rollback', 'doctor',
    'service', 'daemon'].map((command) => [command, '--bogus']),
  ['bogus', '--help'],
  ['connect'], ['connect', 'example/vault', '--bogus'], ['connect', 'example/vault', 'extra'],
  ['add'], ['add', ''], ['add', 'new-source', '--bogus'], ['add', 'new-source', '--conflict', 'bogus'], ['add', 'new-source', '--name', '../bad'],
  ['add', 'new-source', '--list'], ['add', 'new-source', '--skill', ' , '],
  ['add', 'new-source', '--no-install', '--target', 'codex'],
  ['import'], ['import', 'opencode', '--bogus'], ['import', 'opencode', '--conflict', 'bogus'], ['import', 'opencode', 'extra'],
  ['install'], ['install', '--bogus'], ['install', 'demo', '--dry-run'], ['install', 'demo', 'extra'], ['install', '../bad'],
  ['install', 'demo', '--target'], ['install', 'demo', '--device', 'remote', '--target'],
  ['install', 'demo', '--device', 'remote', '--target', ' , '], ['install', 'demo', '--device'],
  ['uninstall'], ['uninstall', '--bogus'], ['uninstall', 'demo', '--dry-run'], ['uninstall', 'demo', 'extra'],
  ['uninstall', 'demo', '--device', 'remote', '--target'], ['uninstall', 'demo', '-d', '../bad'],
  ['uninstall', 'demo', '--target', '../bad'], ['uninstall', 'demo', '-d', 'remote', '-t', 'codex,../bad'],
  ['install', 'demo', '--target', 'constructor'], ['install', 'demo', '-t', '__proto__'], ['pack', 'install', 'demo', '-t', 'prototype'],
  ['delete', '--yes'], ['delete', '--bogus', '--yes'], ['delete', 'demo', '--yes', '--dry-run'], ['delete', 'demo', 'extra', '--yes'],
  ...['status', 'profiles', 'import', 'use', 'use-device', 'fork', 'link', 'unlink', 'enable', 'disable']
    .map((subcommand) => ['instructions', subcommand, ...instructionOperands[subcommand] ?? [], '--bogus']),
  ['instructions', 'unknown'], ['instructions', 'use'], ['instructions', 'use-device'], ['instructions', 'link'], ['instructions', 'unlink'],
  ['instructions', 'link', '--bogus'], ['instructions', 'unlink', '--bogus'], ['instructions', 'use', '--bogus'],
  ['instructions', 'import', '--name'], ['instructions', 'enable', '--profile'], ['instructions', 'disable', '--device'],
  ['instructions', 'fork', '--name'], ['instructions', 'use', 'shared', '--path'], ['instructions', 'enable', '--from-local', '--use-vault'],
  ['instructions', 'use', '../bad'], ['instructions', 'fork', '../bad'], ['instructions', 'fork', '--name', '../bad'],
  ['instructions', 'use', 'shared', 'extra'], ['instructions', 'link', 'AGENTS.md', 'extra'], ['instructions', 'use-device', 'local', 'extra'],
  ['instructions', 'fork', 'personal', 'extra'], ['instructions', 'fork', 'personal', '--name', 'other'],
  ['instructions', 'import', '--name', 'personal', '--from', '.codex/AGENTS.md', '--bogus'],
  ['instructions', 'import', '--from', '.codex/AGENTS.md', '--to', ' , '],
  ...['status', 'profiles', 'show', 'import', 'use', 'auto-adopt']
    .map((subcommand) => ['plugins', subcommand, ...pluginOperands[subcommand] ?? [], '--bogus']),
  ['plugins', 'unknown'], ['plugins', 'show'], ['plugins', 'use'], ['plugins', 'auto-adopt', 'shared'],
  ['plugins', 'auto-adopt', 'shared', 'bogus'], ['plugins', 'auto-adopt', '../bad', 'on'], ['plugins', 'import', '--name'],
  ['plugins', 'import', '--name', '../bad', '--plugin', 'demo@test'], ['plugins', 'use', 'shared', '--device'],
  ['plugins', 'import', '--name', 'another', '--plugin', 'demo@test', '--auto-adopt', '--no-auto-adopt'],
  ['plugins', 'import', '--name', 'another', '--plugin', 'demo@test', 'extra'],
  ['plugins', 'import', 'extra', '--name', 'another', '--plugin', 'demo@test'],
  ['plugins', 'import', '--name', 'another', '--auto-adopt', '--plugin', ' , '],
  ['plugin', 'import', '--name', 'another', '--plugin', 'demo@test', 'extra'],
  ['device', 'unknown'], ['device', 'show'], ['device', 'show', 'local', '--bogus'], ['device', 'list', 'extra'],
  ['pack', 'unknown'], ['pack', 'show'], ['pack', 'show', 'demo', 'extra'], ['pack', 'install', 'demo', '--bogus'],
  ['pack', 'install', 'demo', '--target'], ['pack', 'install', 'demo', '-t', ' , '], ['pack', 'install', '../bad'],
  ['target'], ['target', 'unknown'], ['target', 'add', 'extra'], ['target', 'add', 'extra', 'extra-skills', '--bogus'],
  ['target', 'add', 'extra', 'extra-skills', '--mode'], ['target', 'add', 'extra', 'extra-skills', '--mode', 'bogus'],
  ['target', 'add', 'extra', '--extra-skills'], ['target', 'add', 'extra', ' '], ['target', 'add', 'one,two', 'extra-skills'], ['target', 'remove'], ['target', 'remove', 'codex', '--bogus'],
  ['target', 'remove', 'codex', 'extra'], ['target', 'auto-adopt', 'codex', 'off', '--bogus'], ['target', 'auto-import', 'codex', 'bogus'],
  ['auto-adopt', 'bogus'], ['auto-adopt', 'off', '--bogus'], ['auto-adopt', 'on', 'extra'],
  ['policy', 'unknown'], ['policy', 'set', 'delete-unassigned-skills'], ['policy', 'set', 'bogus', 'on'],
  ['policy', 'set', 'delete-unassigned-skills', 'bogus'], ['policy', 'set', 'delete-unassigned-skills', 'on', '--bogus'],
  ['sync', 'extra'], ['scan', 'extra'], ['check', 'extra'], ['rollback', 'extra'],
  ['service'], ['service', 'unknown'], ['service', 'install', '--bogus'], ['service', 'install', 'extra'],
  ['daemon', '--interval'], ['daemon', '--interval', '1', '--bogus'], ['daemon', 'extra'],
];

test('invalid arguments exit 1 before changing the vault, the remote, or services', async (t) => {
  const { run, snapshot } = await fixture(t);
  const before = await snapshot();
  const failures = [];
  for (const args of invalid) {
    const code = await exitCode(run(args));
    const after = await snapshot();
    const changed = Object.keys(before).filter((key) => after[key] !== before[key]);
    if (code !== 1 || changed.length) failures.push({ args: args.join(' '), code, changed });
  }
  assert.deepEqual(failures, []);
});

test('plugin import validates its two required choices before initializing a vault', async (t) => {
  const home = await tempDir(t, 'skillsync-plugin-arguments-');
  const vault = path.join(home, 'vault');
  await git(['init', '-q', vault]);
  await mkdir(path.join(home, '.config', 'skillsync'), { recursive: true });
  await writeFile(path.join(home, '.config', 'skillsync', 'config.json'),
    JSON.stringify({ repoPath: vault, deviceId: 'local' }));

  for (const alias of ['plugin', 'plugins']) {
    for (const agent of ['codex', 'claude']) {
      for (const [args, expected] of [
        [[], /Usage: skillsync plugins import/],
        [['--auto-adopt'], /Usage: skillsync plugins import/],
        [['--name', 'shared'], /Non-interactive plugin import requires --plugin/],
        [['shared', '--plugin', 'demo@test,missing-marketplace'], /Plugin selector must use plugin@marketplace/],
        [['shared', '--plugins', 'demo@..'], /Plugin marketplace must be one non-empty path segment/],
      ]) {
        await assert.rejects(runCli(home, [alias, 'import', '--agent', agent, ...args]), expected);
        assert.deepEqual(await readdir(vault), ['.git']);
        assert.equal(await exists(path.join(vault, '.git', 'skillsync')), false);
      }
    }
  }
});

test('failures that depend on vault state commit and push nothing', async (t) => {
  const { vault, run, snapshot } = await fixture(t);
  const { head, remote, device } = await snapshot();
  for (const args of [
    ['install', 'demo', '--target', 'toString'],
    ['install', 'demo', '--target', 'missing'],
    ['uninstall', 'demo', '--target', 'missing'],
    ['uninstall', 'demo', '-d', 'remote', '--target', 'missing'],
    ['install', 'demo', '--device', 'missing'],
    ['uninstall', 'demo', '--device', 'missing'],
    ['install', 'missing', '--device', 'remote'],
    ['uninstall', 'missing'],
    ['uninstall', 'missing', '--device', 'remote'],
    ['uninstall', 'demo', '--device', 'remote', '--global'],
    ['delete', 'missing', '--yes'],
    ['pack', 'install', 'missing'],
    ['plugins', 'use', 'shared', '--device', 'missing'],
    ['plugins', 'auto-adopt', 'missing', 'on'],
    ['instructions', 'use', 'missing'],
    ['instructions', 'use-device', 'missing'],
    ['instructions', 'unlink', 'not-linked.md'],
  ]) {
    assert.equal(await exitCode(run(args)), 1, args.join(' '));
    assert.deepEqual(await snapshot().then((after) => [after.head, after.remote, after.device]), [head, remote, device], args.join(' '));
  }
  assert.match((await git(['status', '--porcelain'], vault)).stdout, /skills\/demo\/SKILL\.md/);
});

test('add and empty-pack install validate the entire target selection before changing the vault', async (t) => {
  const { vault, run, snapshot } = await fixture(t);
  await writeFile(path.join(vault, 'packs', 'empty.json'), JSON.stringify({ name: 'empty', skills: [] }));
  const before = await snapshot();
  for (const command of [['add', 'new-source'], ['pack', 'install', 'empty']]) {
    for (const selection of [
      ['--target', 'missing'], ['--target', 'codex,missing'],
      ['-t', 'missing', '--target', 'codex'], ['--global', '--target', 'missing'],
    ]) {
      await assert.rejects(run([...command, ...selection]), /Unknown target on this device: missing/);
      assert.deepEqual(await snapshot(), before);
      assert.equal(await exists(path.join(vault, 'skills', 'new-source')), false);
    }
  }
  for (const selection of [[], ['--target', 'codex'], ['--global']]) {
    assert.match((await run(['pack', 'install', 'empty', ...selection])).stdout, /Pack empty has no skills/);
    assert.deepEqual(await snapshot(), before);
  }
});

test('invalid remote and plugin edits leave newly detected local skills alone', async (t) => {
  const { home, vault, run, snapshot } = await fixture(t);
  await setTargetAutoImport({ vaultPath: vault, deviceId: 'local', name: 'codex', enabled: true });
  const folder = path.join(home, 'local', 'codex', 'new');
  await mkdir(folder);
  await writeFile(path.join(folder, 'SKILL.md'), '# New local skill\n');
  await writeFile(path.join(vault, 'skills', 'demo', 'SKILL.md'), '# Demo\n');
  const before = await snapshot();

  for (const [args, message] of [
    [['install', 'demo', '--device', 'missing'], /Unknown device: missing/],
    [['plugins', 'auto-adopt', 'missing', 'on'], /Plugin profile not found: missing/],
  ]) {
    await assert.rejects(run(args), message);
  }

  assert.deepEqual(await snapshot(), before);
  assert.equal(await exists(path.join(vault, 'skills', 'new')), false);
  assert.equal(await readFile(path.join(folder, 'SKILL.md'), 'utf8'), '# New local skill\n');
});

test('instruction assignments reject local path options for remote devices', async (t) => {
  const { run, snapshot } = await fixture(t);
  const before = await snapshot();
  for (const args of [['use', 'shared'], ['use-device', 'local']]) {
    await assert.rejects(run(['instructions', ...args, '--device', 'remote', '--path', 'AGENTS.md']),
      /--path applies only to the current device/);
  }
  assert.deepEqual(await snapshot(), before);
});

test('delete and uninstall clear assignments whose skill folder is already gone', async (t) => {
  const { vault, run } = await fixture(t);
  const remote = path.join(path.dirname(vault), 'remote.git');
  await run(['install', 'demo', '--global']);
  await rm(path.join(vault, 'skills', 'demo'), { recursive: true });
  await rebuildRegistry(vault);
  const assignments = async (deviceId) => {
    const device = await loadDevice(vault, deviceId);
    return [device.installed.demo, device.global_installed.includes('demo')];
  };

  await run(['uninstall', 'demo', '--global']);
  assert.deepEqual(await assignments('local'), [['codex'], false]);
  await run(['uninstall', 'demo', '--device', 'remote']);
  assert.deepEqual(await assignments('remote'), [undefined, false]);
  await run(['uninstall', 'demo']);
  assert.deepEqual(await assignments('local'), [undefined, false]);
  assert.doesNotMatch((await git(['show', 'main:devices/local.json'], remote)).stdout, /"demo"/);

  const deleted = await fixture(t);
  await rm(path.join(deleted.vault, 'skills', 'demo'), { recursive: true });
  await rebuildRegistry(deleted.vault);
  assert.match((await deleted.run(['delete', 'demo', '--yes'])).stdout, /Deleted demo from the vault\./);
  for (const deviceId of ['local', 'remote']) {
    const { stdout } = await git(['show', `main:devices/${deviceId}.json`], path.join(deleted.home, 'remote.git'));
    assert.doesNotMatch(stdout, /"demo"/, deviceId);
  }
});

test('an uninstall that removes nothing publishes nothing', async (t) => {
  const { vault, run, snapshot } = await fixture(t);
  await run(['uninstall', 'demo']);
  // The folder is gone but the registry still lists demo, which is no longer assigned here.
  await rm(path.join(vault, 'skills', 'demo'), { recursive: true });
  await writeFile(path.join(vault, 'packs', 'pending.json'), JSON.stringify({ name: 'pending', skills: [] }));
  const before = await snapshot();
  for (const [args, message] of [
    [['uninstall', 'demo'], 'No matching assignment for demo on local'],
    [['uninstall', 'demo', '--global'], 'No matching assignment for demo on local (global)'],
  ]) {
    await assert.rejects(run(args), (error) => {
      assert.equal(error.code, 1);
      assert.equal(error.stderr.trim(), `skillsync: ${message}`);
      return true;
    }, args.join(' '));
  }
  const after = await snapshot();
  assert.deepEqual([after.head, after.remote], [before.head, before.remote]);
  assert.match(after.status, /packs\/pending\.json/);
});

test('a remote edit publishes earlier pending edits along with its own change', async (t) => {
  const { home, run } = await fixture(t);
  const remote = path.join(home, 'remote.git');
  await run(['uninstall', 'demo', '-d', 'remote', '-t', 'codex']);
  assert.equal((await git(['show', 'main:skills/demo/SKILL.md'], remote)).stdout, '# Pending edit\n');
  assert.doesNotMatch((await git(['show', 'main:devices/remote.json'], remote)).stdout, /"demo"/);
});

test('help and missing-operand usage advertise supported setup, instruction, and add options without running commands', async (t) => {
  const { run, snapshot } = await fixture(t);
  const before = await snapshot();
  const { stdout: help } = await run(['--help']);
  const commands = help.split('\n').map((line) => line.trim());
  for (const [command, options] of [
    ['setup', ['--name', '--repo', '--path', '--yes']],
    ['connect', ['--path']],
    ['instructions import', ['--name', '--from', '--to', '--separate']],
    ['instructions use', ['--device', '--path']],
    ['instructions enable', ['--profile', '--path', '--from-local', '--use-vault']],
    ['add', ['--name', '--skill', '--target', '--global', '--conflict']],
    ['delete', ['--yes']],
  ]) {
    const usage = commands.find((line) => line.startsWith(`skillsync ${command} `));
    assert.ok(usage, command);
    const advertised = usage.match(/--[\w-]+/g);
    for (const option of options) assert.ok(advertised?.includes(option), `${command} ${option}`);
  }
  for (const command of ['skillsync status', 'skillsync doctor', 'skillsync target remove <name>']) {
    assert.ok(commands.includes(command), command);
  }
  for (const [args, prefix] of [
    [['uninstall', '--help'], 'skillsync uninstall '],
    [['install', '-h'], 'skillsync install '],
    [['delete', 'demo', '--yes', '-h'], 'skillsync delete '],
    [['target', 'remove', '--help'], 'skillsync target remove '],
    [['target', '--help'], 'skillsync target '],
    [['plugin', '--agent', 'claude', '--help'], 'skillsync plugins '],
  ]) {
    const shown = (await run(args)).stdout.split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim());
    assert.deepEqual(shown, commands.filter((line) => line.startsWith(prefix)), args.join(' '));
  }
  await assert.rejects(run(['add']), (error) => {
    assert.equal(error.code, 1);
    assert.ok(error.stderr.includes(commands.find((line) => line.startsWith('skillsync add '))));
    return true;
  });
  assert.deepEqual(await snapshot(), before);
});

test('an omitted plugin subcommand is equivalent to status for either alias and provider', async (t) => {
  const { run, snapshot } = await fixture(t);
  const before = await snapshot();
  for (const agent of ['codex', 'claude']) {
    const options = ['--agent', agent];
    const { stdout } = await run(['plugins', 'status', ...options]);
    for (const alias of ['plugin', 'plugins']) {
      assert.equal((await run([alias, ...options])).stdout, stdout);
    }
  }
  assert.deepEqual(await snapshot(), before);
});

async function runMenu({ home, run }, choices, inputs = [], confirmations = []) {
  const preload = await writePromptPreload(home, `const choices = ${JSON.stringify(choices)};
const inputs = ${JSON.stringify(inputs)};
const confirmations = ${JSON.stringify(confirmations)};
export async function select({ message, choices: offered }) {
  const next = choices.shift();
  if (!offered.some(({ value }) => value === next)) throw new Error('Unexpected menu choice: ' + next);
  console.log('selected ' + next + ' from ' + message);
  return next;
}
export async function input() { return inputs.shift(); }
export async function confirm() { return confirmations.shift() ?? false; }
`);
  return run([], ['--import', preload]);
}

test('the TUI treats paths, target names and profile names as literal values', async (t) => {
  const fixtureState = await fixture(t);
  const { home, vault, snapshot } = fixtureState;
  const remote = path.join(home, 'remote.git');
  const reported = async () => JSON.parse((await git(['show', 'main:state/local.json'], remote)).stdout);
  const paths = ['-h', '--help', '--no-install', '--name'];
  for (const [i, name] of paths.entries()) {
    await mkdir(path.join(home, name));
    await writeFile(path.join(home, name, 'SKILL.md'), `---\nname: local-${i}\n---\n${name}\n`);
  }
  await writeFile(path.join(home, '--from'), '# Alternate instructions\n');
  const choices = [...paths.map(() => 'add'), 'targets', 'add', 'settings', 'toggle-instructions', 'import',
    'settings', 'toggle-instructions', 'link', 'quit'];
  const inputs = [...paths, '--help', '--global', '-t', '--from', '--from', '--link'];
  const { stdout } = await runMenu(fixtureState, choices, inputs);
  for (const [i, name] of paths.entries()) {
    assert.equal(await readFile(path.join(vault, 'skills', `local-${i}`, 'SKILL.md'), 'utf8'),
      await readFile(path.join(home, name, 'SKILL.md'), 'utf8'));
  }
  let device = await loadLocalDevice(vault, 'local');
  const cwd = await realpath(home);
  assert.equal(device.targets['--help'].path, path.join(cwd, '--global'));
  assert.equal(device.targets['--help'].scan_path, path.join(cwd, '-t'));
  assert.equal((await reported()).targets['--help'].auto_adopt, false);
  assert.equal(device.instructions.agents.profile, '--from');
  assert.equal(await readFile(path.join(home, '--link'), 'utf8'), '# Alternate instructions\n');
  assert.doesNotMatch(stdout, /Usage:/);
  const profile = globalInstructionsVaultPath(vault, '--path');
  await writeFile(profile, '# Selected instructions\n');
  const updated = await runMenu(fixtureState, [
    'settings', 'toggle-instructions', 'use:--path', 'targets', 'target:--help', 'auto-adopt', 'quit',
  ]);
  assert.doesNotMatch(updated.stdout, /Usage:/);
  device = await loadLocalDevice(vault, 'local');
  assert.equal(device.targets['--help'].auto_import, true);
  assert.equal((await reported()).targets['--help'].auto_adopt, true);
  assert.equal(device.instructions.agents.applied_profile, '--path');
  assert.equal(await realpath(path.join(home, '--link')), await realpath(profile));

  const removed = await runMenu(fixtureState, [
    'settings', 'toggle-instructions', 'fork', 'targets', 'target:--help', 'remove', 'quit',
  ], ['-h'], [true]);
  assert.doesNotMatch(removed.stdout, /Usage:/);
  device = await loadLocalDevice(vault, 'local');
  assert.equal(Object.hasOwn(device.targets, '--help'), false);
  assert.equal(device.instructions.agents.applied_profile, '-h');
  assert.equal(await realpath(path.join(home, '--link')), await realpath(globalInstructionsVaultPath(vault, '-h')));
  const report = await reported();
  assert.equal(Object.hasOwn(report.targets, '--help'), false);
  assert.equal(report.instructions.agents.applied_profile, '-h');
  assert.equal((await git(['show', 'main:globals/agents/-h.md'], remote)).stdout, '# Selected instructions\n');

  // Each rejected answer prints its error and returns to the menu, where Quit ends the session cleanly.
  const before = await snapshot();
  for (const [choices, inputs, error] of [
    [['add'], [''], /skillsync: Usage: skillsync add /],
    [['targets', 'add'], ['', 'extra-target', ''], /skillsync: Target name must be one non-empty path segment/],
    [['targets', 'add'], ['../outside', 'extra-target', ''], /skillsync: Target name must be one non-empty path segment/],
    [['settings', 'toggle-instructions', 'import'], ['--from', ''], /skillsync: Missing value for --name/],
    [['settings', 'toggle-instructions', 'fork'], ['../outside'], /skillsync: Instruction profile must be one non-empty path segment/],
  ]) {
    const { stdout, stderr } = await runMenu(fixtureState, [...choices, 'quit'], inputs);
    assert.match(stderr, error);
    assert.match(stdout, /^selected quit from SkillSync$/m);
    assert.deepEqual(await snapshot(), before, JSON.stringify(inputs));
  }
});

test('Ctrl+C in a nested TUI prompt exits without reopening the menu', async (t) => {
  const { home, run } = await fixture(t);
  const preload = await writePromptPreload(home, `const choices = ['add', 'quit'];
export async function select({ message }) {
  console.log('menu: ' + message);
  return choices.shift();
}
export async function input() {
  throw Object.assign(new Error('User force closed the prompt with SIGINT'), { name: 'ExitPromptError' });
}
`);
  await assert.rejects(run([], ['--import', preload]), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /skillsync: User force closed the prompt with SIGINT/);
    assert.deepEqual(error.stdout.match(/menu: .*/g), ['menu: SkillSync']);
    return true;
  });
});

test('documented aliases, option order and dashed paths keep working', async (t) => {
  const { home, vault, run } = await fixture(t);
  await mkdir(path.join(home, '-source'));
  await writeFile(path.join(home, '-source', 'SKILL.md'), '# Dashed\n');
  for (const args of [
    ['installed', '-d', 'local'],
    ['agents', 'profiles'],
    ['plugin', 'show', 'shared'],
    ['devices', 'show', 'local'],
    ['packs', 'install', 'demo', '-g'],
    ['install', 'demo', '-d', 'remote', '-t', 'codex'],
    ['uninstall', 'demo', '-d', 'remote', '-t', 'codex'],
    ['install', '-g', 'demo'],
    ['uninstall', 'demo', '-g'],
    ['target', 'add', 'extra', '-skills', '--mode', 'copy', '--scan-path', './scan', '--no-auto-import'],
    ['target', 'auto-import', 'extra', 'on'],
    ['target', 'remove', 'extra'],
    ['auto-adopt', 'true'],
    ['auto-adopt'],
    ['policy', 'set', 'delete-unassigned-skills', 'false'],
    ['plugins', 'import', 'selected', '--plugins', 'demo@test', '--no-auto-adopt'],
    ['plugins', 'use', 'selected', '-d', 'remote'],
    ['instructions', 'fork', '--name', 'personal'],
    ['instructions', 'fork', 'team'],
    ['add', '-source', '--name', 'dashed', '--all-targets', '-y'],
    ['delete', 'dashed', '-y'],
    ['import', 'opencode', '--conflict', 'skip'],
  ]) {
    assert.equal(await exitCode(run(args)), 0, args.join(' '));
  }
  const device = await loadLocalDevice(vault, 'local');
  assert.equal(device.instructions.agents.profile, 'team');
  assert.ok(await exists(path.join(vault, 'skills', 'imported', 'SKILL.md')));
});
