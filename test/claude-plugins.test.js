import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { saveConfig } from '../src/core/config.js';
import { git, run } from '../src/core/git.js';
import { tempDir } from '../test-support/temp-dir.js';
import { seedSharedPluginProfile } from '../test-support/plugin-profile.js';
import {
  importablePluginSelectors,
  listPluginAssignments,
  listPluginProfiles,
  listPluginStates,
  loadLocalPluginState,
  loadPluginProfile,
  loadPluginState,
  normalizeClaudePluginList,
  pluginProfilePath,
  pluginStatePath,
  removePluginFromProfile,
  savePluginProfile,
  saveRemovedPlugins,
  syncPlugins,
  updatePlugins,
} from '../src/core/plugins.js';
import { syncVault } from '../src/core/sync.js';
import { applyFilesystemPlan } from '../src/core/transaction.js';

// Real `claude plugin list --json` and `claude plugin marketplace list --json` output (Claude Code 2.1.321).
const listOutput = await readFile(new URL('./fixtures/claude-plugin-list.json', import.meta.url), 'utf8');
const marketplaceOutput = await readFile(new URL('./fixtures/claude-marketplace-list.json', import.meta.url), 'utf8');
const DAY = 24 * 60 * 60 * 1000;

// A stand-in for the `claude` CLI that keeps its own installs and marketplaces.
function fakeClaude({ plugins, marketplaces = [], fail = () => null }) {
  const installed = plugins.map((id) => (typeof id === 'string'
    ? { id, version: '1.0.0', scope: 'user', enabled: true }
    : id));
  const calls = [];
  return {
    calls,
    commandAvailable: async () => true,
    async runCommand(command, args) {
      assert.equal(command, 'claude');
      const call = args.join(' ');
      calls.push(call);
      const failure = fail(call);
      if (failure) throw failure;
      if (call === 'plugin list --json') return { stdout: JSON.stringify(installed) };
      if (call === 'plugin marketplace list --json') return { stdout: JSON.stringify(marketplaces) };
      if (call.startsWith('plugin marketplace add ')) {
        marketplaces.push({ name: args[3].split('/').at(-1), source: 'github', repo: args[3] });
        return { stdout: '{}' };
      }
      if (call.startsWith('plugin install ')) {
        const marketplace = args[2].split('@')[1];
        if (marketplace !== 'anthropic-plugin-directory' && !marketplaces.some(({ name }) => name === marketplace)) {
          throw new Error(`Marketplace "${marketplace}" not found`);
        }
        installed.push({ id: args[2], version: '1.0.0', scope: 'user', enabled: true });
        return { stdout: '{}' };
      }
      if (call.startsWith('plugin update ') || call.startsWith('plugin marketplace update ')) return { stdout: '{}' };
      throw new Error(`Unexpected claude command: ${call}`);
    },
  };
}

const changes = (calls) => calls.filter((call) => !call.endsWith('list --json'));

test('Claude inventory separates what is installed here from what another device can install', () => {
  const inventory = normalizeClaudePluginList([
    ...JSON.parse(listOutput),
    { id: 'cc-plugin-agents-md@builtin', scope: 'user', enabled: true },
    { id: 'drafts@skills-dir', version: 'unknown', scope: 'user', enabled: true },
    { id: 'wip@dev-plugins', version: '0.1.0', scope: 'user', enabled: false },
    { id: 'tool@monorepo', version: '1.0.0', scope: 'user', enabled: true },
    { id: 'team-tools@hyperframes', version: '1.0.0', scope: 'project', enabled: true },
    { id: 'docs@synced', version: '1.0.0', scope: 'synced', enabled: true },
  ], [
    ...JSON.parse(marketplaceOutput),
    { name: 'dev-plugins', source: 'directory', path: '/home/user/dev-plugins' },
    { name: 'monorepo', source: 'github', repo: 'acme/monorepo' },
    { name: '../escape', source: 'github', repo: 'acme/escape' },
  ], {
    monorepo: { source: { source: 'github', repo: 'acme/monorepo', sparsePaths: ['.claude-plugin', 'plugins'] } },
  });

  assert.deepEqual(inventory.installed.map(({ selector, portable }) => [selector, portable]), [
    ['cc-plugin-agents-md@builtin', false],
    ['drafts@skills-dir', false],
    ['hyperframes@hyperframes', true],
    ['remotion@anthropic-plugin-directory', true],
    ['tool@monorepo', false],
    ['vercel@anthropic-plugin-directory', true],
    ['wip@dev-plugins', false],
  ]);
  assert.deepEqual(importablePluginSelectors(inventory.installed, 'claude'), [
    'hyperframes@hyperframes',
    'remotion@anthropic-plugin-directory',
    'vercel@anthropic-plugin-directory',
  ]);
  assert.deepEqual(inventory.marketplaces, {
    'dev-plugins': null,
    hyperframes: 'heygen-com/hyperframes',
    monorepo: null,
  });
  assert.deepEqual(inventory.warnings, ['Skipped Claude Code plugin marketplace with an unsupported name: ../escape']);
});

test('a Claude plugin installed on one device reaches the others without touching Claude settings', async (t) => {
  const macVault = await tempDir(t);
  const vpsVault = await tempDir(t);
  const claudeConfigDir = await tempDir(t);
  const settingsPath = path.join(claudeConfigDir, 'settings.json');
  const settings = '{\n  "theme": "dark",\n  "permissions": { "deny": ["Bash(rm:*)"] }\n}\n';
  await writeFile(settingsPath, settings, { mode: 0o600 });
  await seedSharedPluginProfile(macVault, ['mac', 'vps'], { plugins: [], autoAdopt: true, agent: 'claude' });
  const mac = fakeClaude({
    plugins: JSON.parse(listOutput),
    marketplaces: JSON.parse(marketplaceOutput),
  });
  await syncPlugins({ vaultPath: macVault, deviceId: 'mac', agent: 'claude', ...mac, claudeConfigDir });
  // Each device has its own clone of the vault, and its own private state.
  await cp(path.join(macVault, 'plugins'), path.join(vpsVault, 'plugins'), { recursive: true });

  const vps = fakeClaude({ plugins: ['vercel@anthropic-plugin-directory'] });
  const state = await syncPlugins({ vaultPath: vpsVault, deviceId: 'vps', agent: 'claude', ...vps, claudeConfigDir });

  assert.deepEqual(changes(vps.calls), [
    'plugin marketplace add heygen-com/hyperframes --json',
    'plugin install hyperframes@hyperframes --scope user --json',
    'plugin install remotion@anthropic-plugin-directory --scope user --json',
  ]);
  assert.deepEqual(state.errors, []);
  assert.equal(state.applied_profile, 'shared');
  assert.deepEqual((await loadPluginState(vpsVault, 'vps', 'claude')).marketplaces, {
    hyperframes: 'heygen-com/hyperframes',
  });
  assert.equal(await readFile(settingsPath, 'utf8'), settings);
});

for (const installation of ['unneeded', 'successful', 'failed']) {
  test(`Claude daily updates run after ${installation} plugin installation`, async (t) => {
    const vaultPath = await tempDir(t);
    await seedSharedPluginProfile(vaultPath, ['vps'], {
      plugins: ['hyperframes@hyperframes', 'vercel@anthropic-plugin-directory'],
      marketplaces: { hyperframes: 'heygen-com/hyperframes' },
      agent: 'claude',
    });
    const claude = fakeClaude({
      plugins: installation === 'unneeded'
        ? ['hyperframes@hyperframes', 'vercel@anthropic-plugin-directory']
        : ['vercel@anthropic-plugin-directory'],
      marketplaces: JSON.parse(marketplaceOutput),
      fail: (call) => {
        if (installation === 'failed' && call.startsWith('plugin install ')) return new Error('install failed');
        if (call.startsWith('plugin update vercel@')) return new Error('network down');
      },
    });
    const { updateTargets, missing } = await syncPlugins({ vaultPath, deviceId: 'vps', agent: 'claude', ...claude });
    const installed = installation !== 'failed';
    assert.deepEqual(missing, installed ? [] : ['hyperframes@hyperframes']);
    assert.deepEqual(changes(claude.calls), installation === 'unneeded' ? [] : [
      'plugin install hyperframes@hyperframes --scope user --json',
    ]);
    const update = async (now) => {
      claude.calls.length = 0;
      const result = await updatePlugins({ vaultPath, agent: 'claude', targets: updateTargets, runCommand: claude.runCommand, now });
      return { result, calls: [...claude.calls] };
    };
    const start = Date.parse('2026-11-09T12:00:00Z');

    const first = await update(start);
    const sameDay = await update(start + DAY - 1);
    const errorsDuringTheDay = (await loadLocalPluginState(vaultPath, 'claude')).update_errors;
    const nextDay = await update(start + DAY);

    assert.deepEqual(first.calls, [
      'plugin marketplace update hyperframes --json',
      ...(installed ? ['plugin update hyperframes@hyperframes --scope user --json'] : []),
      'plugin update vercel@anthropic-plugin-directory --scope user --json',
    ]);
    assert.deepEqual(first.result.errors, ['Could not update vercel@anthropic-plugin-directory; update it from Claude Code /plugin']);
    assert.deepEqual(sameDay, { result: null, calls: [] });
    assert.deepEqual(errorsDuringTheDay, first.result.errors);
    assert.deepEqual(nextDay.calls, first.calls);
  });
}

test('a plugin update stops at its time limit and never runs twice at once', async (t) => {
  const vaultPath = await tempDir(t);
  const targets = { marketplaces: ['hyperframes'], plugins: ['hyperframes@hyperframes'] };
  let nested;
  const runCommand = async () => {
    nested ??= await updatePlugins({ vaultPath, agent: 'claude', targets, runCommand });
    return { stdout: '{}' };
  };

  const timedOut = await updatePlugins({ vaultPath, agent: 'claude', targets, runCommand, deadlineMs: 0 });
  await updatePlugins({ vaultPath, agent: 'claude', targets, runCommand, now: Date.now() + DAY });

  assert.deepEqual(timedOut.errors, ['Stopped updating Claude Code plugins at the time limit; the rest update next time']);
  assert.equal(nested, null);
});

test('Claude daily updates respect the local marketplace source', async (t) => {
  const vaultPath = await tempDir(t);
  const cases = [
    { name: 'matching', source: 'acme/tools', local: { source: 'github', repo: 'acme/tools' } },
    { name: 'directory', source: 'acme/tools', local: { source: 'directory', path: '/local/tools' } },
    { name: 'different', source: 'acme/tools', local: { source: 'github', repo: 'other/tools' } },
    { name: 'sparse', source: 'acme/tools', local: { source: 'github', repo: 'acme/tools', sparsePaths: ['tools'] } },
    { name: 'hasOwnProperty', source: 'acme/tools' },
    { name: 'local-only', local: { source: 'file', path: '/local/marketplace.json' } },
    { name: 'builtin' },
    { name: 'skills-dir' },
    { name: 'anthropic-plugin-directory' },
    { name: 'toString', local: { source: 'github', repo: 'acme/tools' } },
  ];
  const plugins = cases.map(({ name }) => `notes@${name}`);
  const marketplaces = Object.fromEntries(cases.filter(({ source }) => source)
    .map(({ name, source }) => [name, source]));
  await seedSharedPluginProfile(vaultPath, ['vps'], { plugins, marketplaces, agent: 'claude' });
  const claude = fakeClaude({
    plugins,
    marketplaces: cases.filter(({ local }) => local).map(({ name, local }) => ({ name, ...local })),
  });

  const { updateTargets } = await syncPlugins({
    vaultPath,
    deviceId: 'vps',
    agent: 'claude',
    claudeConfigDir: path.join(vaultPath, '.claude'),
    ...claude,
  });
  await updatePlugins({ vaultPath, agent: 'claude', targets: updateTargets, runCommand: claude.runCommand });

  assert.deepEqual(changes(claude.calls), [
    'plugin marketplace update matching --json',
    'plugin update notes@anthropic-plugin-directory --scope user --json',
    'plugin update notes@matching --scope user --json',
    'plugin update notes@toString --scope user --json',
  ]);
});

test('installed plugins from local marketplaces are never reinstalled, and source conflicts are reported', async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['mac'], {
    plugins: ['wip@dev-plugins', 'other@dev-plugins'],
    marketplaces: { 'dev-plugins': 'acme/dev-plugins' },
    agent: 'claude',
  });
  const claude = fakeClaude({
    plugins: [{ id: 'wip@dev-plugins', version: '0.1.0', scope: 'user', enabled: false }],
    marketplaces: [{ name: 'dev-plugins', source: 'directory', path: '/home/user/dev-plugins' }],
  });

  const state = await syncPlugins({ vaultPath, deviceId: 'mac', agent: 'claude', ...claude });

  assert.deepEqual(changes(claude.calls).filter((call) => !call.includes('update')), []);
  assert.deepEqual(state.disabled, ['wip@dev-plugins']);
  assert.deepEqual(state.missing, ['other@dev-plugins']);
  assert.deepEqual(state.installed, []);
  assert.deepEqual(state.errors, [
    'Could not install other@dev-plugins; the dev-plugins marketplace on this device comes from a local folder, not acme/dev-plugins',
  ]);
});

test("an unused local marketplace never decides where another device's plugin comes from", async (t) => {
  const vaultPath = await tempDir(t);
  const claudeConfigDir = await tempDir(t);
  // `alpha` sorts first, so its sources would win if it reported an unused marketplace.
  await seedSharedPluginProfile(vaultPath, ['alpha', 'beta'], { plugins: [], autoAdopt: true, agent: 'claude' });
  const beta = fakeClaude({ plugins: ['foo@mk'], marketplaces: [{ name: 'mk', source: 'github', repo: 'org/mk' }] });
  const betaState = await syncPlugins({ vaultPath, deviceId: 'beta', agent: 'claude', ...beta, claudeConfigDir });
  const alpha = fakeClaude({ plugins: [], marketplaces: [{ name: 'mk', source: 'github', repo: 'someone-else/mk' }] });

  const alphaState = await syncPlugins({ vaultPath, deviceId: 'alpha', agent: 'claude', ...alpha, claudeConfigDir });
  const { updateTargets } = await syncPlugins({ vaultPath, deviceId: 'beta', agent: 'claude', ...beta, claudeConfigDir });

  assert.deepEqual(changes(alpha.calls), []);
  assert.deepEqual(alphaState.errors, [
    'Could not install foo@mk; the mk marketplace on this device comes from someone-else/mk, not org/mk',
  ]);
  assert.equal(alphaState.profile_hash, betaState.profile_hash);
  assert.deepEqual(updateTargets, { marketplaces: ['mk'], plugins: ['foo@mk'] });
});

test('a marketplace in a damaged report never outranks one this device can install from', async (t) => {
  const vaultPath = await tempDir(t);
  const claudeConfigDir = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['alpha', 'beta'], { plugins: ['foo@mk'], autoAdopt: true, agent: 'claude' });
  const file = pluginStatePath(vaultPath, 'beta', 'claude');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ device_id: 'beta', profile: 'shared', installed: {}, marketplaces: { mk: 'unrelated/mk' } }));
  const alpha = fakeClaude({ plugins: [], marketplaces: [{ name: 'mk', source: 'github', repo: 'org/mk' }] });

  const state = await syncPlugins({ vaultPath, deviceId: 'alpha', agent: 'claude', ...alpha, claudeConfigDir });

  assert.deepEqual(changes(alpha.calls), ['plugin install foo@mk --scope user --json']);
  assert.deepEqual(state.errors, ['Ignored invalid installed in the Claude Code plugin report for beta']);
});

test('a first install publishes the marketplace source it used and updates that marketplace', async (t) => {
  const vaultPath = await tempDir(t);
  const claudeConfigDir = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['alpha', 'beta'], {
    plugins: ['bar@mk', 'foo@mk'], autoAdopt: true, agent: 'claude',
  });
  const mk = { name: 'mk', source: 'github', repo: 'org/mk' };
  const alpha = fakeClaude({
    plugins: [],
    marketplaces: [mk],
    fail: (call) => call.startsWith('plugin install bar@mk') && new Error('install failed'),
  });
  const beta = fakeClaude({ plugins: ['bar@mk', 'foo@mk'], marketplaces: [mk] });
  const sync = (deviceId, claude) => syncPlugins({ vaultPath, deviceId, agent: 'claude', ...claude, claudeConfigDir });

  const alphaState = await sync('alpha', alpha);
  const installs = changes(alpha.calls);
  alpha.calls.length = 0;
  await sync('alpha', alpha);
  const betaState = await sync('beta', beta);

  assert.deepEqual(installs, [
    'plugin install bar@mk --scope user --json',
    'plugin install foo@mk --scope user --json',
  ]);
  assert.equal(alphaState.profile_hash, betaState.profile_hash);
  assert.deepEqual(alphaState.updateTargets, { marketplaces: ['mk'], plugins: ['foo@mk'] });
  // The failed install waits for a manual sync even though the first install added a source.
  assert.deepEqual(changes(alpha.calls), []);
});

for (const fromFolder of [[], ['foo@mk']]) {
  test(`the daemon retries an install once its marketplace is repaired (${fromFolder.length} other plugins from it)`, async (t) => {
    const vaultPath = await tempDir(t);
    const claudeConfigDir = await tempDir(t);
    const plugins = ['bar@mk', ...fromFolder];
    await seedSharedPluginProfile(vaultPath, ['mac'], { plugins, autoAdopt: true, agent: 'claude' });
    const sync = (claude) => syncPlugins({ vaultPath, deviceId: 'mac', agent: 'claude', ...claude, claudeConfigDir });
    const folder = fakeClaude({ plugins: fromFolder, marketplaces: [{ name: 'mk', source: 'directory', path: '/home/user/mk' }] });
    const { failed } = await sync(folder);
    // The user replaces the folder marketplace with org/mk and uninstalls its plugins.
    const github = fakeClaude({ plugins: [], marketplaces: [{ name: 'mk', source: 'github', repo: 'org/mk' }] });

    const state = await sync(github);

    assert.deepEqual(Object.keys(failed), ['bar@mk']);
    assert.deepEqual(changes(github.calls), plugins.map((selector) => `plugin install ${selector} --scope user --json`));
    assert.deepEqual(state.missing, []);
  });
}

test('Claude profile display and installs use only recorded portable marketplace sources', async (t) => {
  const home = await tempDir(t);
  const vaultPath = path.join(home, 'vault');
  await git(['init', '--quiet', vaultPath], home);
  await saveConfig({ repoPath: vaultPath, deviceId: 'vps' }, path.join(home, '.config', 'skillsync', 'config.json'));
  const plugins = [
    'notes@anthropic-plugin-directory', 'notes@hasOwnProperty', 'notes@local',
    'notes@matching', 'notes@skills-dir', 'notes@toString',
  ];
  await seedSharedPluginProfile(vaultPath, ['vps'], {
    agent: 'claude', plugins, marketplaces: { matching: 'acme/matching' },
  });
  const claude = fakeClaude({
    plugins: [],
    marketplaces: [
      { name: 'hasOwnProperty', source: 'github', repo: 'acme/own' },
      { name: 'local', source: 'directory', path: path.join(home, 'local-marketplace') },
      { name: 'matching', source: 'github', repo: 'acme/matching' },
      { name: 'toString', source: 'github', repo: 'acme/string' },
    ],
  });

  const { stdout } = await run(process.execPath, ['src/cli.js', 'plugins', 'show', 'shared', '--agent', 'claude'], {
    env: { HOME: home },
  });
  const state = await syncPlugins({
    vaultPath, deviceId: 'vps', agent: 'claude', claudeConfigDir: path.join(home, '.claude'), ...claude,
  });

  assert.deepEqual(stdout.trimEnd().split('\n'), [
    'shared (6 plugins; auto-adopt off)',
    '- notes@anthropic-plugin-directory',
    '- notes@hasOwnProperty',
    '- notes@local',
    '- notes@matching (from acme/matching)',
    '- notes@skills-dir',
    '- notes@toString',
  ]);
  assert.deepEqual(changes(claude.calls), [
    'plugin install notes@anthropic-plugin-directory --scope user --json',
    'plugin install notes@hasOwnProperty --scope user --json',
    'plugin install notes@matching --scope user --json',
    'plugin install notes@toString --scope user --json',
  ]);
  assert.deepEqual(state.missing, ['notes@local', 'notes@skills-dir']);
  assert.match(state.failed['notes@local'].reason, /configure a portable source for local in Claude Code/);
  assert.match(state.failed['notes@skills-dir'].reason, /remove this plugin from the shared profile/);
});

test('Claude checkout metadata must be readable before syncing plugins', async (t) => {
  const vaultPath = await tempDir(t);
  const deviceId = 'vps';
  const agent = 'claude';
  const claudeConfigDir = path.join(vaultPath, '.claude');
  const metadata = path.join(claudeConfigDir, 'plugins', 'known_marketplaces.json');
  await mkdir(path.dirname(metadata), { recursive: true });
  const plugins = ['notes@team', 'official@anthropic-plugin-directory'];
  await seedSharedPluginProfile(vaultPath, [deviceId], {
    agent, plugins: ['official@anthropic-plugin-directory'], autoAdopt: true,
  });
  const claude = fakeClaude({ plugins, marketplaces: [{ name: 'team', source: 'github', repo: 'acme/team' }] });
  let now = Date.now();
  const sync = async () => {
    claude.calls.length = 0;
    const state = await syncPlugins({ vaultPath, deviceId, agent, claudeConfigDir, ...claude });
    await updatePlugins({ vaultPath, agent, targets: state.updateTargets, runCommand: claude.runCommand, now });
    now += DAY;
    return state;
  };

  assert.equal((await sync()).available, true);
  const officialUpdate = 'plugin update official@anthropic-plugin-directory --scope user --json';
  assert.deepEqual(changes(claude.calls), [
    'plugin marketplace update team --json',
    'plugin update notes@team --scope user --json',
    officialUpdate,
  ]);

  const sparse = JSON.stringify({ team: { source: { source: 'github', repo: 'acme/team', sparsePaths: ['tools'] } } });
  await writeFile(metadata, sparse);
  assert.equal((await sync()).available, true);
  assert.deepEqual(changes(claude.calls), [officialUpdate]);
  const stateFile = pluginStatePath(vaultPath, deviceId, agent);
  const report = await readFile(stateFile, 'utf8');
  const assertInspectionFailure = async () => {
    const state = await sync();
    assert.equal(state.available, false);
    assert.deepEqual(state.errors, ['Could not inspect Claude Code plugins on this device']);
    assert.deepEqual(changes(claude.calls), []);
    assert.equal(await readFile(stateFile, 'utf8'), report);
  };
  for (const invalid of ['{', 'null']) {
    await writeFile(metadata, invalid);
    await assertInspectionFailure();
  }
  await rm(metadata);
  await mkdir(metadata);
  await assertInspectionFailure();

  await rm(metadata, { recursive: true });
  await writeFile(metadata, sparse);
  const repaired = await sync();
  assert.equal(repaired.available, true);
  assert.deepEqual(repaired.errors, []);
  assert.deepEqual(changes(claude.calls), [officialUpdate]);
});

test('a failed install waits for a manual sync instead of repeating every daemon cycle', async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['vps'], { plugins: ['deploy@anthropic-plugin-directory'], agent: 'claude' });
  const approval = Object.assign(new Error('claude plugin install failed (1)\n✘ needs confirmation'), {
    stdout: '{"command":"install","outcome":"failed","failureCode":"command_source_refused","shownCommand":{"sha256":"abc"}}\n',
  });
  const claude = fakeClaude({ plugins: [], fail: (call) => (call.startsWith('plugin install') ? approval : null) });
  const sync = (retryFailed) => syncPlugins({ vaultPath, deviceId: 'vps', agent: 'claude', ...claude, retryFailed });
  const installs = () => claude.calls.filter((call) => call.startsWith('plugin install')).length;

  const first = await sync(false);
  const daemon = await sync(false);
  const afterDaemon = installs();
  const manual = await sync(true);
  const afterManual = installs();
  await savePluginProfile({
    vaultPath, name: 'shared', plugins: ['deploy@anthropic-plugin-directory', 'vercel@anthropic-plugin-directory'], agent: 'claude',
  });
  await sync(false);

  assert.deepEqual(first.errors, ['Could not install deploy@anthropic-plugin-directory; it needs approval in Claude Code /plugin']);
  assert.deepEqual(first.failed, {
    'deploy@anthropic-plugin-directory': {
      profile_hash: first.profile_hash,
      reason: 'it needs approval in Claude Code /plugin',
    },
  });
  assert.equal(afterDaemon, 1);
  assert.deepEqual(daemon.errors, []);
  assert.equal(daemon.errorsChanged, false);
  assert.deepEqual(daemon.missing, ['deploy@anthropic-plugin-directory']);
  assert.equal(afterManual, 2);
  assert.deepEqual(manual.errors, first.errors);
  // A changed profile is a new request, so even the daemon tries again.
  assert.equal(installs(), 4);
});

test('a removed plugin stays out of an auto-adopting profile while another device still has it', async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['mac', 'vps'], {
    plugins: ['hyperframes@hyperframes'], autoAdopt: true, agent: 'claude',
  });
  const mac = fakeClaude({ plugins: JSON.parse(listOutput), marketplaces: JSON.parse(marketplaceOutput) });
  await syncPlugins({ vaultPath, deviceId: 'mac', agent: 'claude', ...mac });

  const removed = await removePluginFromProfile({
    vaultPath,
    deviceId: 'vps',
    selector: 'hyperframes@hyperframes',
    agent: 'claude',
  });
  const vps = fakeClaude({ plugins: [] });
  const state = await syncPlugins({ vaultPath, deviceId: 'vps', agent: 'claude', ...vps });

  assert.deepEqual(removed, { profile: 'shared', installedOn: ['mac'] });
  assert.deepEqual((await loadPluginProfile(vaultPath, 'shared', 'claude')).plugins, []);
  assert.deepEqual(changes(vps.calls), [
    'plugin install remotion@anthropic-plugin-directory --scope user --json',
    'plugin install vercel@anthropic-plugin-directory --scope user --json',
  ]);
  assert.equal(state.applied_profile, 'shared');
  await assert.rejects(
    () => removePluginFromProfile({ vaultPath, deviceId: 'vps', selector: 'hyperframes@hyperframes', agent: 'claude' }),
    /hyperframes@hyperframes is not in the shared Claude Code plugin profile/,
  );
});

test('remote Claude report damage preserves valid fields and permits removal', async (t) => {
  const selector = 'vercel@anthropic-plugin-directory';
  const missing = 'missing@anthropic-plugin-directory';
  const installed = { selector, name: 'vercel', marketplace: 'anthropic-plugin-directory', enabled: true };
  const marketplaces = { hyperframes: 'heygen-com/hyperframes' };
  for (let mask = 0; mask < 8; mask++) {
    const [badInstall, badMarketplace, badMissing] = [1, 2, 4].map((bit) => Boolean(mask & bit));
    const vaultPath = await tempDir(t);
    await seedSharedPluginProfile(vaultPath, ['mac', 'vps'], {
      plugins: [selector], autoAdopt: true, agent: 'claude',
    });
    const file = pluginStatePath(vaultPath, 'mac', 'claude');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({
      device_id: 'mac',
      profile: 'shared',
      installed: badInstall ? {} : [installed],
      marketplaces: badMarketplace ? { ...marketplaces, invalid: 42 } : marketplaces,
      missing: badMissing ? [missing, 7] : [missing],
    }));

    const warnings = [];
    const [report] = await listPluginStates(vaultPath, 'claude', warnings);
    const removed = await removePluginFromProfile({ vaultPath, deviceId: 'vps', selector, agent: 'claude' });

    assert.deepEqual(report.installed, badInstall ? [] : [installed]);
    assert.deepEqual(report.marketplaces, marketplaces);
    assert.deepEqual(report.missing, [missing]);
    const badFields = [
      badInstall && 'installed',
      badMarketplace && 'marketplaces entry',
      badMissing && 'missing entry',
    ].filter(Boolean);
    assert.deepEqual(warnings, badFields.map((field) => `Ignored invalid ${field} in the Claude Code plugin report for mac`));
    assert.deepEqual(removed, { profile: 'shared', installedOn: badInstall ? [] : ['mac'] });
  }
});

test('plugin updates run after skill sync releases the apply lock', async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['vps'], { plugins: ['vercel@anthropic-plugin-directory'], agent: 'claude' });
  const claude = fakeClaude({
    plugins: ['vercel@anthropic-plugin-directory'],
    fail: (call) => (call.startsWith('plugin update') ? new Error('network down') : null),
  });
  let applyDuringUpdate;
  const runCommand = async (command, args) => {
    if (args[1] === 'update') {
      // A skill install started while plugins update must not find the apply lock taken.
      applyDuringUpdate = await applyFilesystemPlan({ vaultPath, deviceId: 'vps', roots: [], operations: [] })
        .then(() => 'ran', (error) => error.message);
    }
    return claude.runCommand(command, args);
  };

  const sync = () => syncVault({
    vaultPath,
    deviceId: 'vps',
    pull: false,
    pushChanges: false,
    updatePlugins: true,
    pluginCommands: { commandAvailable: async (command) => command === 'claude', runCommand },
  });

  const result = await sync();
  // The sync has already pushed by the time updates run, so a broken update step only reports.
  await rm(path.join(vaultPath, '.skillsync-local', 'plugins', 'claude-update'), { recursive: true });
  await writeFile(path.join(vaultPath, '.skillsync-local', 'plugins', 'claude-update'), 'not a directory');
  const broken = await sync();
  const brokenAgain = await sync();

  assert.equal(applyDuringUpdate, 'ran');
  assert.deepEqual(result.claudePlugins.errors, [
    'Could not update vercel@anthropic-plugin-directory; update it from Claude Code /plugin',
  ]);
  assert.match(broken.claudePlugins.errors.join('\n'), /Could not run the daily plugin update/);
  assert.equal(broken.claudePlugins.errorsChanged, true);
  // The same failure next cycle is not news, so the service logs it once.
  assert.equal(brokenAgain.claudePlugins.errorsChanged, false);
  assert.match((await loadLocalPluginState(vaultPath, 'claude')).update_errors.join('\n'), /Could not run the daily plugin update/);

  // An unwritable update directory fails with a differently named lease file each time.
  const updateRoot = path.join(vaultPath, '.skillsync-local', 'plugins', 'claude-update');
  await rm(updateRoot, { force: true });
  await mkdir(updateRoot);
  await chmod(updateRoot, 0o500);
  t.after(() => chmod(updateRoot, 0o700).catch(() => {}));
  const denied = await sync();
  const deniedAgain = await sync();
  assert.match(denied.claudePlugins.errors.join('\n'), /Could not run the daily plugin update/);
  assert.equal(deniedAgain.claudePlugins.errorsChanged, false);

  // A failure after the lease is taken must stay recorded across cycles, not flip on and off.
  await chmod(updateRoot, 0o700);
  await mkdir(path.join(updateRoot, 'state.json'));
  const unsaved = [await sync(), await sync(), await sync()];
  assert.deepEqual(unsaved.map((run) => run.claudePlugins.errorsChanged), [true, false, false]);
  assert.match((await loadLocalPluginState(vaultPath, 'claude')).update_errors.join('\n'), /Could not run the daily plugin update/);
});

test("an unreadable report of this device's own is replaced through the report writer, never deleted", async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['vps'], { plugins: ['vercel@anthropic-plugin-directory'], agent: 'claude' });
  const reportPath = pluginStatePath(vaultPath, 'vps', 'claude');
  const corrupt = () => mkdir(path.dirname(reportPath), { recursive: true }).then(() => writeFile(reportPath, '{'));
  const sync = (options) => syncPlugins({ vaultPath, deviceId: 'vps', agent: 'claude', ...options });

  await corrupt();
  const unavailable = await sync({ commandAvailable: async () => false });
  const unavailableReport = await loadPluginState(vaultPath, 'vps', 'claude');
  await corrupt();
  const replacement = { version: 1, device_id: 'vps', provider: 'claude', installed: [] };
  // Another writer replaces the report after this sync read it.
  await sync({ commandAvailable: async () => {
    await writeFile(reportPath, JSON.stringify(replacement));
    return false;
  } });
  const afterConcurrentWrite = await loadPluginState(vaultPath, 'vps', 'claude');
  await corrupt();
  const available = await sync(fakeClaude({ plugins: ['vercel@anthropic-plugin-directory'] }));

  assert.deepEqual(unavailable.errors, ['Claude Code CLI is not installed', "Rewrote this device's unreadable Claude Code plugin report"]);
  assert.deepEqual(unavailableReport.missing, ['vercel@anthropic-plugin-directory']);
  assert.equal(unavailableReport.applied_profile, null);
  assert.deepEqual(afterConcurrentWrite, replacement);
  assert.equal(available.applied_profile, 'shared');
  assert.equal((await loadPluginState(vaultPath, 'vps', 'claude')).applied_profile, 'shared');
});

test('Claude plugin sync never runs claude without an assignment or the claude binary', async (t) => {
  const vaultPath = await tempDir(t);
  const calls = [];
  const options = {
    vaultPath,
    deviceId: 'vps',
    agent: 'claude',
    commandAvailable: async (command) => {
      calls.push(`which ${command}`);
      return false;
    },
    runCommand: async (command) => {
      calls.push(command);
      throw new Error('claude must not run');
    },
  };

  assert.equal(await syncPlugins(options), null);
  assert.deepEqual(calls, []);

  await seedSharedPluginProfile(vaultPath, ['vps'], { plugins: ['vercel@anthropic-plugin-directory'], agent: 'claude' });
  const state = await syncPlugins(options);

  assert.deepEqual(calls, ['which claude']);
  assert.deepEqual(state.errors, ['Claude Code CLI is not installed']);
  assert.equal(await loadPluginState(vaultPath, 'vps', 'claude'), null);
});

test('Claude plugin files and removals stay out of the Codex paths that 0.14.0 clients read', async (t) => {
  const vaultPath = await tempDir(t);
  for (const agent of ['codex', 'claude']) {
    await seedSharedPluginProfile(vaultPath, ['mac'], { plugins: [`demo@${agent}-market`], agent });
    await saveRemovedPlugins({ vaultPath, profile: 'shared', plugins: [`gone@${agent}-market`], agent });
    await syncPlugins({
      vaultPath,
      deviceId: 'mac',
      agent,
      commandAvailable: async () => true,
      runCommand: async (_command, args) => ({
        stdout: agent === 'codex'
          ? JSON.stringify({ installed: [{ pluginId: 'demo@codex-market', enabled: true }] })
          : JSON.stringify(args[1] === 'list'
            ? [{ id: 'demo@claude-market', scope: 'user', enabled: true }]
            : []),
      }),
    });
  }

  assert.equal(pluginProfilePath(vaultPath, 'shared'), path.join(vaultPath, 'plugins', 'profiles', 'shared.json'));
  assert.equal(
    pluginProfilePath(vaultPath, 'shared', 'claude'),
    path.join(vaultPath, 'plugins', 'claude', 'profiles', 'shared.json'),
  );
  // 0.14.0 lists *.json in each of these directories and never reads plugins/removed or plugins/claude.
  for (const directory of ['profiles', 'assignments', 'state']) {
    assert.deepEqual(await readdir(path.join(vaultPath, 'plugins', directory)), [
      directory === 'profiles' ? 'shared.json' : 'mac.json',
    ]);
  }
  assert.deepEqual((await readdir(path.join(vaultPath, 'plugins'))).sort(), [
    'assignments', 'claude', 'profiles', 'removed', 'state',
  ]);
  assert.deepEqual(JSON.parse(await readFile(pluginProfilePath(vaultPath, 'shared'), 'utf8')), {
    version: 1,
    name: 'shared',
    provider: 'codex',
    auto_adopt: false,
    plugins: ['demo@codex-market'],
  });
  assert.deepEqual((await listPluginProfiles(vaultPath)).map(({ plugins }) => plugins), [['demo@codex-market']]);
  assert.deepEqual((await listPluginStates(vaultPath)).map(({ provider }) => provider), ['codex']);
  assert.equal((await listPluginAssignments(vaultPath)).length, 1);
  assert.deepEqual((await listPluginStates(vaultPath, 'claude')).map(({ provider }) => provider), ['claude']);
});

test('marketplace sources with credentials or local paths never reach the vault', async (t) => {
  const vaultPath = await tempDir(t);
  const claudeConfigDir = await tempDir(t);
  const sources = {
    password: 'https://me:secret@example.com/team/tools.git',
    token: 'https://secret@example.com/team/tools.git',
    query: 'https://example.com/marketplace.json?key=secret',
    file: 'file:///tmp/secret.git',
    folder: '/tmp/secret.git',
    ssh: 'ssh://git@example.com/team/tools.git',
    scp: 'git@example.com:team/tools.git',
  };
  const plugins = Object.keys(sources).map((name) => `notes@${name}`);
  // Earlier versions stored these sources.
  const profilePath = pluginProfilePath(vaultPath, 'shared', 'claude');
  await seedSharedPluginProfile(vaultPath, ['mac'], { plugins, marketplaces: {}, autoAdopt: true, agent: 'claude' });
  const stored = JSON.parse(await readFile(profilePath, 'utf8'));
  await writeFile(profilePath, JSON.stringify({ ...stored, marketplaces: sources }));
  assert.deepEqual((await loadPluginProfile(vaultPath, 'shared', 'claude')).marketplaces, {
    password: null, token: null, query: null, file: null, folder: null, scp: sources.scp, ssh: sources.ssh,
  });

  const claude = fakeClaude({
    plugins, marketplaces: Object.entries(sources).map(([name, url]) => ({ name, source: 'git', url })),
  });
  await syncPlugins({ vaultPath, deviceId: 'mac', agent: 'claude', ...claude, claudeConfigDir });
  const report = await readFile(pluginStatePath(vaultPath, 'mac', 'claude'), 'utf8');
  assert.doesNotMatch(report, /secret/);
  assert.deepEqual(Object.keys(JSON.parse(report).marketplaces), ['scp', 'ssh']);
});

test('auto-adoption skips a plugin whose marketplace is another repository on its device', async (t) => {
  const vaultPath = await tempDir(t);
  const claudeConfigDir = await tempDir(t);
  const sync = (deviceId, claude) => syncPlugins({ vaultPath, deviceId, agent: 'claude', ...claude, claudeConfigDir });
  await seedSharedPluginProfile(vaultPath, ['alpha', 'beta', 'gamma', 'omega'], { plugins: [], autoAdopt: true, agent: 'claude' });
  const tools = (repo) => ({ name: 'tools', source: 'github', repo });
  await sync('alpha', fakeClaude({ plugins: ['first@tools'], marketplaces: [tools('org1/tools')] }));
  await sync('beta', fakeClaude({ plugins: ['second@tools'], marketplaces: [tools('org2/tools')] }));
  await sync('gamma', fakeClaude({
    plugins: ['third@tools'], marketplaces: [{ name: 'tools', source: 'git', url: 'https://github.com/Org1/tools.git' }],
  }));

  const omega = fakeClaude({ plugins: [] });
  const { errors } = await sync('omega', omega);
  assert.deepEqual(changes(omega.calls).filter((call) => !call.includes('update')), [
    'plugin marketplace add org1/tools --json',
    'plugin install first@tools --scope user --json',
    'plugin install third@tools --scope user --json',
  ]);
  assert.deepEqual(errors, ['Did not adopt second@tools from beta; its tools marketplace is org2/tools, not org1/tools']);
});

test('a plugin installed from another repository leaves the profile pending', async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['mac'], {
    plugins: ['notes@tools'], marketplaces: { tools: 'team/tools' }, agent: 'claude',
  });
  const claude = fakeClaude({ plugins: ['notes@tools'], marketplaces: [{ name: 'tools', source: 'github', repo: 'other/tools' }] });
  const state = await syncPlugins({ vaultPath, deviceId: 'mac', agent: 'claude', ...claude });
  assert.equal(state.applied_profile, null);
  assert.deepEqual(state.errors, ['notes@tools on this device comes from other/tools, not team/tools']);
  assert.deepEqual(changes(claude.calls), []);
});

test('repeating an interrupted plugin removal finishes it', async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['mac'], { plugins: ['notes@tools'], agent: 'claude' });
  await saveRemovedPlugins({ vaultPath, profile: 'shared', plugins: ['notes@tools'], agent: 'claude' });
  await removePluginFromProfile({ vaultPath, deviceId: 'mac', selector: 'notes@tools', agent: 'claude' });
  assert.deepEqual((await loadPluginProfile(vaultPath, 'shared', 'claude')).plugins, []);
});

test('a rejected profile source cannot be replaced by a same-name marketplace', async (t) => {
  const vaultPath = await tempDir(t);
  const options = { vaultPath, deviceId: 'mac', agent: 'claude', claudeConfigDir: await tempDir(t) };
  const plugins = ['notes@team', 'vercel@anthropic-plugin-directory'];
  const { profile } = await seedSharedPluginProfile(vaultPath, ['mac'], { plugins, autoAdopt: true, agent: 'claude' });
  const marketplaces = { team: 'https://me:synthetic-password@example.org/secret/team.git' };
  const file = pluginProfilePath(vaultPath, 'shared', 'claude');
  await writeFile(file, JSON.stringify({ ...profile, marketplaces }));

  for (const installed of [[], ['notes@team']]) {
    const claude = fakeClaude({
      plugins: installed,
      marketplaces: [{ name: 'team', source: 'github', repo: 'unrelated/team' }],
    });
    const state = await syncPlugins({ ...options, ...claude });
    assert.deepEqual(changes(claude.calls), ['plugin install vercel@anthropic-plugin-directory --scope user --json']);
    assert.deepEqual(state.missing, ['notes@team']);
    assert.equal(state.applied_profile, null);
    assert.deepEqual(state.updateTargets, { marketplaces: [], plugins: ['vercel@anthropic-plugin-directory'] });
    assert.match(state.errors.join('\n'), /team.*source/);
    assert.doesNotMatch(JSON.stringify(state), /synthetic-password/);
  }
  await assert.rejects(savePluginProfile({ ...options, name: 'other', plugins, marketplaces }), /team marketplace/);
});

test('a legacy report cannot offer plugins from a rejected source for auto-adoption', async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['mac', 'vps'], { plugins: [], agent: 'claude', autoAdopt: true });
  const file = pluginStatePath(vaultPath, 'mac', 'claude');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({
    device_id: 'mac',
    installed: [{ name: 'notes', marketplace: 'team' }, { name: 'vercel', marketplace: 'anthropic-plugin-directory' }],
    marketplaces: { team: 'https://me:synthetic-password@example.org/team.git' },
  }));
  const claude = fakeClaude({ plugins: [], marketplaces: [{ name: 'team', source: 'github', repo: 'unrelated/team' }] });
  const state = await syncPlugins({ vaultPath, deviceId: 'vps', agent: 'claude', claudeConfigDir: await tempDir(t), ...claude });
  assert.deepEqual(changes(claude.calls), ['plugin install vercel@anthropic-plugin-directory --scope user --json']);
  assert.doesNotMatch(JSON.stringify(state), /synthetic-password/);
  assert.equal(state.applied_profile, 'shared');
  const offline = await syncPlugins({ vaultPath, deviceId: 'mac', agent: 'claude', commandAvailable: async () => false });
  assert.doesNotMatch(JSON.stringify(offline), /synthetic-password/);
  assert.deepEqual(offline.installed.map(({ selector }) => selector), ['vercel@anthropic-plugin-directory']);
});

test('the daemon relists Claude plugins before trusting a cache with a private marketplace', async (t) => {
  const vaultPath = await tempDir(t);
  const options = { vaultPath, deviceId: 'mac', agent: 'claude', claudeConfigDir: await tempDir(t), reuseInventory: true };
  await seedSharedPluginProfile(vaultPath, ['mac'], { plugins: ['notes@team'], agent: 'claude' });
  const marketplace = { name: 'team', source: 'git', url: 'https://example.com/team.git' };
  const claude = fakeClaude({ plugins: ['notes@team'], marketplaces: [marketplace] });
  await syncPlugins({ ...options, ...claude });
  const directory = path.join(vaultPath, '.skillsync-local', 'plugins');
  const file = path.join(directory, 'claude-inventory.json');
  const cache = JSON.parse(await readFile(file, 'utf8'));
  marketplace.url = 'https://me:synthetic-password@example.com/team.git';
  cache.marketplaces.team = marketplace.url;
  cache.warnings = [marketplace.url];
  await writeFile(path.join(directory, 'claude.json'), JSON.stringify({ version: 1, warnings: [marketplace.url] }));
  assert.doesNotMatch(JSON.stringify(await loadLocalPluginState(vaultPath, 'claude')), /synthetic-password/);
  for (const version of new Set([1, cache.version])) {
    await writeFile(file, JSON.stringify({ ...cache, version }));
    claude.calls.length = 0;
    const state = await syncPlugins({ ...options, ...claude });
    assert.ok(claude.calls.includes('plugin marketplace list --json'));
    assert.equal(state.applied_profile, null);
    assert.deepEqual(state.updateTargets, { marketplaces: [], plugins: [] });
    assert.doesNotMatch(JSON.stringify(state), /synthetic-password/);
    assert.doesNotMatch(await readFile(file, 'utf8'), /synthetic-password/);
  }
});

test('Claude accepts only portable remote sources and valid repository references', () => {
  const invalid = [
    'not-a-repository', './team', '../tools', 'team/../tools', 'C:/Users/me/tools', 'C:\\tools', '\\\\server\\share',
    'git+https://private@example.org/team.git', 'https://token@bad host/team.git', 'https:///team.git',
    'https://example.org', 'https://example.org:bad/team.git', 'ssh://git:password@example.org/team.git',
  ];
  const markets = invalid.map((url, index) => ({ name: String(index), source: 'git', url }));
  markets.push({ name: 'ref', source: 'github', repo: 'org/team', ref: 'main?key=private' });
  const inventory = normalizeClaudePluginList([], markets);
  assert.deepEqual(Object.values(inventory.marketplaces), markets.map(() => null));
});

test('HTTPS host case and default ports are insignificant but self-hosted path case matters', async (t) => {
  const vaultPath = await tempDir(t);
  const plugins = ['notes@team', 'notes@other', 'notes@github'];
  await seedSharedPluginProfile(vaultPath, ['mac'], {
    plugins, agent: 'claude',
    marketplaces: { team: 'https://git.example.org/Team', other: 'https://git.example.org/team', github: 'org/Tool' },
  });
  const claude = fakeClaude({
    plugins,
    marketplaces: [
      ...['team', 'other'].map((name) => ({ name, source: 'git', url: 'https://Git.Example.org:443/Team' })),
      { name: 'github', source: 'git', url: 'https://GitHub.com:443/ORG/tool.git' },
    ],
  });
  const state = await syncPlugins({ vaultPath, deviceId: 'mac', agent: 'claude', claudeConfigDir: await tempDir(t), ...claude });
  assert.deepEqual(state.missing, ['notes@other']);
  assert.deepEqual(state.updateTargets.plugins, ['notes@github', 'notes@team']);
});

test('a peer cannot supply a plugin for a known repository without a matching source', async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['mac', 'vps'], {
    plugins: ['first@tools'], marketplaces: { tools: 'team/tools' }, agent: 'claude', autoAdopt: true,
  });
  const file = pluginStatePath(vaultPath, 'mac', 'claude');
  await mkdir(path.dirname(file), { recursive: true });
  for (const marketplaces of [[], undefined, {}]) {
    await writeFile(file, JSON.stringify({ device_id: 'mac', installed: [{ name: 'other', marketplace: 'tools' }], marketplaces }));
    const claude = fakeClaude({ plugins: ['first@tools'], marketplaces: [{ name: 'tools', source: 'github', repo: 'team/tools' }] });
    const state = await syncPlugins({ vaultPath, deviceId: 'vps', agent: 'claude', claudeConfigDir: await tempDir(t), ...claude });
    assert.deepEqual(changes(claude.calls), []);
    assert.deepEqual(state.updateTargets.plugins, ['first@tools']);
  }
});

test('removed and disabled plugins cannot choose the repository for active plugins', async (t) => {
  const vaultPath = await tempDir(t);
  const options = { vaultPath, agent: 'claude', claudeConfigDir: await tempDir(t) };
  await seedSharedPluginProfile(vaultPath, ['alpha', 'beta', 'omega'], { plugins: [], autoAdopt: true, agent: 'claude' });
  const tools = (repo) => ({ name: 'tools', source: 'github', repo });
  const alpha = fakeClaude({
    plugins: ['old@tools', { id: 'off@tools', enabled: false, scope: 'user' }], marketplaces: [tools('first/tools')],
  });
  await syncPlugins({ ...options, deviceId: 'alpha', ...alpha });
  await removePluginFromProfile({ ...options, deviceId: 'alpha', selector: 'old@tools' });
  const beta = fakeClaude({ plugins: ['active@tools'], marketplaces: [tools('second/tools')] });
  await syncPlugins({ ...options, deviceId: 'beta', ...beta });
  const omega = fakeClaude({ plugins: [] });
  await syncPlugins({ ...options, deviceId: 'omega', ...omega });
  assert.deepEqual(changes(omega.calls), [
    'plugin marketplace add second/tools --json',
    'plugin install active@tools --scope user --json',
  ]);
});

test('an installed plugin with a missing configured source stays pending without a reinstall', async (t) => {
  const vaultPath = await tempDir(t);
  await seedSharedPluginProfile(vaultPath, ['mac'], {
    plugins: ['notes@tools'], marketplaces: { tools: 'team/tools' }, agent: 'claude',
  });
  const claude = fakeClaude({ plugins: ['notes@tools'] });
  const state = await syncPlugins({ vaultPath, deviceId: 'mac', agent: 'claude', claudeConfigDir: await tempDir(t), ...claude });
  assert.equal(state.applied_profile, null);
  assert.deepEqual(state.missing, ['notes@tools']);
  assert.match(state.errors.join('\n'), /notes@tools.*missing.*team\/tools/);
  assert.deepEqual(changes(claude.calls), []);
});

test('unsupported legacy marketplace plugins can be removed one at a time without copying their source', async (t) => {
  const vaultPath = await tempDir(t);
  const options = { vaultPath, deviceId: 'mac', agent: 'claude', claudeConfigDir: await tempDir(t) };
  const plugins = ['first@tools', 'second@tools'];
  const { profile } = await seedSharedPluginProfile(vaultPath, ['mac'], { plugins, agent: 'claude' });
  const file = pluginProfilePath(vaultPath, 'shared', 'claude');
  const legacy = JSON.stringify({ ...profile, marketplaces: { tools: 'https://user:synthetic-secret@example.org/tools' } });
  await writeFile(file, legacy);
  await removePluginFromProfile({ ...options, selector: plugins[0] });
  assert.equal(await readFile(file, 'utf8'), legacy);
  const claude = fakeClaude({ plugins: [], marketplaces: [{ name: 'tools', source: 'github', repo: 'other/tools' }] });
  assert.deepEqual((await syncPlugins({ ...options, ...claude })).missing, [plugins[1]]);
  assert.deepEqual(changes(claude.calls), []);
  await removePluginFromProfile({ ...options, selector: plugins[1] });
  assert.deepEqual((await loadPluginProfile(vaultPath, 'shared', 'claude')).plugins, []);
  assert.doesNotMatch(await readFile(file, 'utf8'), /synthetic-secret/);
});
