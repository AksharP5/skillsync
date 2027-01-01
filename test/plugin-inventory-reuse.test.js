import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedSharedPluginProfile } from '../test-support/plugin-profile.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git } from '../src/core/git.js';
import { loadPluginState, savePluginProfile, syncPlugins } from '../src/core/plugins.js';
import { syncVault } from '../src/core/sync.js';

const HOUR = 60 * 60 * 1000;

async function setup(t, plugins) {
  const root = await tempDir(t, 'skillsync-plugin-inventory-');
  const [vaultPath, codexHome] = ['vault', 'codex'].map((name) => path.join(root, name));
  await git(['init', '--quiet', vaultPath]);
  await mkdir(codexHome);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
  await seedSharedPluginProfile(vaultPath, ['local'], { plugins });
  const installed = new Set(plugins);
  const calls = [];
  // `listMs` stands in for how long Codex takes to answer.
  const codex = {
    listMs: 0,
    commandAvailable: async () => true,
    async runCommand(_command, [, verb, selector], { timeoutMs }) {
      calls.push(verb);
      if (verb === 'add') installed.add(selector);
      if (verb === 'list' && codex.listMs > timeoutMs) throw new Error(`codex timed out after ${timeoutMs}ms`);
      return { stdout: JSON.stringify({ installed: [...installed].map((pluginId) => ({ pluginId, enabled: true })) }) };
    },
  };
  return { vaultPath, codexHome, installed, codex, taken: () => calls.splice(0) };
}

test('idle syncs reuse the plugin list until the agent, the profile or the day changes', async (t) => {
  const { vaultPath, codexHome, installed, codex, taken } = await setup(t, ['one@market']);
  let now = Date.parse('2026-01-01T00:00:00Z');
  const sync = (options) => syncPlugins({
    vaultPath, deviceId: 'local', reuseInventory: true, now, ...codex, ...options,
  });
  await sync();
  assert.deepEqual(taken(), ['list']);
  now += HOUR;
  assert.equal((await sync()).applied_profile, 'shared');
  assert.deepEqual(taken(), []);

  // A person installs a plugin with Codex itself.
  installed.add('two@market');
  await mkdir(path.join(codexHome, 'plugins', 'cache', 'market', 'two'), { recursive: true });
  await sync();
  assert.deepEqual(taken(), ['list']);
  assert.equal((await loadPluginState(vaultPath, 'local')).installed.length, 2);
  await writeFile(path.join(codexHome, 'config.toml'), '[plugins."two@market"]\nenabled = false\n');
  await sync();
  assert.deepEqual(taken(), ['list']);

  // An old list must not decide that something needs installing.
  now += HOUR;
  installed.add('three@market');
  await savePluginProfile({ vaultPath, name: 'shared', plugins: ['one@market', 'three@market', 'four@market'] });
  await sync();
  assert.deepEqual(taken(), ['list', 'add', 'list']);

  now += HOUR;
  await sync({ retryFailed: true });
  assert.deepEqual(taken(), []);
  now += 25 * HOUR;
  await sync();
  assert.deepEqual(taken(), ['list']);
});

test('the service lets a slow plugin list finish after the sync and then uses it', async (t) => {
  const { vaultPath, codex, taken } = await setup(t, ['one@market']);
  const sync = (options) => syncVault({
    vaultPath, deviceId: 'local', pull: false, pushChanges: false, updatePlugins: true, pluginCommands: codex, ...options,
  });
  codex.listMs = 150_000;
  // A sync a person runs gives up on the list. The service must still get it on its next cycle.
  await sync({ retryFailedPlugins: true, updatePlugins: false });
  assert.deepEqual(taken(), ['list']);
  assert.deepEqual((await sync()).plugins.errors, ['Codex plugin inspection timed out']);
  assert.deepEqual(taken(), ['list', 'list']);

  const { plugins } = await sync();
  assert.deepEqual(plugins.errors, []);
  assert.equal(plugins.applied_profile, 'shared');
  assert.deepEqual(taken(), []);

  assert.deepEqual((await sync({ retryFailedPlugins: true })).plugins.errors, []);
  assert.deepEqual(taken(), []);
});

test('the service refreshes a day-old plugin list after the sync instead of during it', async (t) => {
  const { vaultPath, codex, taken } = await setup(t, ['one@market']);
  const sync = (options) => syncVault({
    vaultPath, deviceId: 'local', pull: false, pushChanges: false, updatePlugins: true, pluginCommands: codex, ...options,
  });
  const inventoryFile = path.join(vaultPath, '.git', 'skillsync', 'plugins', 'codex-inventory.json');
  const inspectedAt = async () => Date.parse(JSON.parse(await readFile(inventoryFile, 'utf8')).inspected_at);
  const ageByADay = async () => writeFile(inventoryFile, JSON.stringify({
    ...JSON.parse(await readFile(inventoryFile, 'utf8')), inspected_at: new Date(Date.now() - 25 * HOUR).toISOString(),
  }));
  await sync();
  await ageByADay();
  taken();

  codex.listMs = 150_000;
  const { plugins } = await sync();
  assert.deepEqual(plugins.errors, []);
  assert.equal(plugins.applied_profile, 'shared');
  assert.deepEqual(taken(), ['list']);
  assert.ok(Date.now() - await inspectedAt() < HOUR);
  await sync();
  assert.deepEqual(taken(), []);

  // Codex stopped answering, so the next sync has to say so.
  await ageByADay();
  codex.listMs = Infinity;
  assert.deepEqual((await sync()).plugins.errors, []);
  assert.deepEqual((await sync()).plugins.errors, ['Codex plugin inspection timed out']);
});
