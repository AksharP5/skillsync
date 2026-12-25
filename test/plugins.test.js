import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, utimes, writeFile } from 'node:fs/promises';

import { tempDir } from '../test-support/temp-dir.js';
import { seedSharedPluginProfile } from '../test-support/plugin-profile.js';
import {
  effectivePluginProfile,
  importablePluginSelectors,
  loadPluginAssignment,
  loadPluginProfile,
  loadPluginState,
  normalizePluginList,
  normalizePluginSelector,
  pluginProfileHash,
  pluginStatePath,
  setPluginProfileAutoAdopt,
  syncPlugins,
} from '../src/core/plugins.js';

async function seedAssignedProfile(t, deviceIds, { plugins, autoAdopt }) {
  const vaultPath = await tempDir(t);
  return { vaultPath, ...await seedSharedPluginProfile(vaultPath, deviceIds, { plugins, autoAdopt }) };
}

function codexInventory(installed) {
  return { stdout: JSON.stringify({ installed }), stderr: '', code: 0 };
}

function fakeCodex(plugins, addedPlugin = (pluginId) => ({ pluginId, enabled: true })) {
  const installed = plugins.map((plugin) => typeof plugin === 'string' ? { pluginId: plugin, enabled: true } : plugin);
  const calls = [];
  return {
    calls,
    commandAvailable: async () => true,
    async runCommand(command, args, options) {
      assert.equal(command, 'codex');
      calls.push({ command, args, options });
      if (args[1] === 'list') return codexInventory(installed);
      if (args[1] === 'add') {
        installed.push(addedPlugin(args[2]));
        return { stdout: '{}', stderr: '', code: 0 };
      }
      throw new Error(`Unexpected Codex command: ${args.join(' ')}`);
    },
  };
}

function installCalls({ calls }) {
  return calls.filter(({ args }) => args[1] === 'add').map(({ args }) => args);
}

function curatedReportEntries(...names) {
  return names.map((name) => ({
    selector: name + '@openai-curated',
    name,
    marketplace: 'openai-curated',
    enabled: true,
  }));
}

test('plugin sync adopts only readable reports for the device named by the file', async (t) => {
  const vaultPath = await tempDir();
  const deviceId = 'local';
  const otherDeviceId = 'other';
  const selected = 'demo@local';
  const discovered = 'extra@local';
  const options = { vaultPath, commandAvailable: async () => true };
  const list = (selectors) => ({
    stdout: JSON.stringify({ installed: selectors.map((pluginId) => ({ pluginId })) }),
  });
  await seedSharedPluginProfile(vaultPath, [deviceId, otherDeviceId], { plugins: [selected] });
  await syncPlugins({
    ...options,
    deviceId: otherDeviceId,
    runCommand: async () => list([selected, discovered]),
  });
  const reportPath = pluginStatePath(vaultPath, otherDeviceId);
  const report = await loadPluginState(vaultPath, otherDeviceId);
  const withDeviceId = (id) => JSON.stringify({ ...report, device_id: id });

  for (const { name, contents, error } of [
    { name: 'matching device ID', contents: JSON.stringify(report) },
    { name: 'malformed JSON', contents: '{invalid', error: SyntaxError },
    { name: 'local device ID', contents: withDeviceId(deviceId), error: /local != other$/ },
    { name: 'third device ID', contents: withDeviceId('third'), error: /third != other$/ },
    { name: 'missing device ID', contents: withDeviceId(undefined), error: /unknown != other$/ },
  ]) {
    await t.test(name, async () => {
      await writeFile(reportPath, contents);
      if (error) await assert.rejects(loadPluginState(vaultPath, otherDeviceId), error);
      else assert.deepEqual(await loadPluginState(vaultPath, otherDeviceId), report);

      for (const autoAdopt of [false, true]) {
        await setPluginProfileAutoAdopt({ vaultPath, name: 'shared', enabled: autoAdopt });
        const additions = [];
        const state = await syncPlugins({
          ...options,
          deviceId,
          runCommand: async (_command, args) => {
            if (args[1] === 'add') additions.push(args[2]);
            return list([selected, ...additions]);
          },
        });

        assert.equal(state.applied_profile, 'shared');
        assert.deepEqual(state.errors, autoAdopt && error
          ? ['Skipped the unreadable Codex plugin report for other']
          : []);
        assert.deepEqual(additions, autoAdopt && !error ? [discovered] : []);
        assert.equal(await readFile(reportPath, 'utf8'), contents);
      }
    });
  }
});

test('idle plugin sync preserves the report file while inspecting fresh inventory', async (t) => {
  const deviceId = 'local';
  const { vaultPath } = await seedAssignedProfile(t, [deviceId], { plugins: ['demo@local'] });
  let enabled = true;
  let inspections = 0;
  const options = {
    vaultPath, deviceId,
    commandAvailable: async () => true,
    runCommand: async () => {
      inspections++;
      return { stdout: JSON.stringify({ installed: [{ pluginId: 'demo@local', enabled }] }) };
    },
  };
  await syncPlugins(options);
  const reportPath = pluginStatePath(vaultPath, deviceId);
  const timestamp = new Date('2000-01-01T00:00:00Z');
  await utimes(reportPath, timestamp, timestamp);

  await syncPlugins(options);
  await syncPlugins(options);

  assert.equal(inspections, 3);
  assert.equal((await stat(reportPath)).mtimeMs, timestamp.getTime());
  enabled = false;
  const changed = await syncPlugins(options);
  assert.deepEqual(changed.disabled, ['demo@local']);
  assert.equal((await loadPluginState(vaultPath, deviceId)).applied_profile, null);
  assert.notEqual((await stat(reportPath)).mtimeMs, timestamp.getTime());
});

test('sync waits for a hanging agent CLI once an hour unless a person asks for it', async (t) => {
  const deviceId = 'vps';
  const { vaultPath } = await seedAssignedProfile(t, [deviceId], { plugins: ['github@openai-curated'] });
  const codex = fakeCodex(['github@openai-curated']);
  const start = Date.parse('2026-01-01T00:00:00Z');
  const minutes = (count) => start + count * 60_000;
  await syncPlugins({ vaultPath, deviceId, now: start, ...codex });
  const report = await readFile(pluginStatePath(vaultPath, deviceId), 'utf8');

  let attempts = 0;
  const hanging = {
    commandAvailable: codex.commandAvailable,
    async runCommand() {
      attempts++;
      throw new Error('codex timed out after 30000ms');
    },
  };
  const sync = async (now, options) => {
    attempts = 0;
    const { available, errors, errorsChanged } = await syncPlugins({ vaultPath, deviceId, now, ...options });
    return { attempts, available, errors, errorsChanged };
  };
  const timedOut = { available: false, errors: ['Codex plugin inspection timed out'] };
  assert.deepEqual(await sync(minutes(2), hanging), { ...timedOut, attempts: 1, errorsChanged: true });
  assert.deepEqual(await sync(minutes(4), hanging), { ...timedOut, attempts: 0, errorsChanged: false });
  assert.deepEqual(await sync(minutes(61), hanging), { ...timedOut, attempts: 0, errorsChanged: false });
  assert.deepEqual(await sync(minutes(63), hanging), { ...timedOut, attempts: 1, errorsChanged: false });
  assert.deepEqual(await sync(minutes(65), { ...hanging, retryFailed: true }), { ...timedOut, attempts: 1, errorsChanged: false });
  assert.equal(await readFile(pluginStatePath(vaultPath, deviceId), 'utf8'), report);

  assert.deepEqual(await sync(minutes(67), { ...codex, retryFailed: true }), {
    attempts: 0, available: true, errors: [], errorsChanged: true,
  });
  assert.equal((await sync(minutes(69), codex)).available, true);
});

test('Codex plugin inventory excludes disabled and product-managed plugins from imports', () => {
  const installed = normalizePluginList({
    installed: [
      {
        pluginId: 'github@openai-curated',
        version: '1.0.0',
        enabled: true,
        authPolicy: 'ON_USE',
      },
      {
        pluginId: 'gmail@openai-curated',
        version: '1.0.0',
        enabled: false,
      },
      {
        name: 'sites',
        marketplaceName: 'openai-bundled',
        version: '1.0.0',
        enabled: true,
      },
    ],
  });

  assert.deepEqual(importablePluginSelectors(installed), [
    'github@openai-curated',
  ]);
  assert.deepEqual(installed[0], {
    selector: 'github@openai-curated',
    name: 'github',
    marketplace: 'openai-curated',
    enabled: true,
    auth_policy: 'ON_USE',
  });
});

test('plugin profiles are normalized and assigned per device', async () => {
  const vaultPath = await tempDir();
  const { profile: saved } = await seedSharedPluginProfile(vaultPath, ['arch'], {
    plugins: [
      'gmail@openai-curated',
      'github@openai-curated',
      'gmail@openai-curated',
    ],
  });

  assert.deepEqual((await loadPluginProfile(vaultPath, 'shared')).plugins, [
    'github@openai-curated',
    'gmail@openai-curated',
  ]);
  assert.equal((await loadPluginProfile(vaultPath, 'shared')).auto_adopt, false);
  assert.deepEqual(await loadPluginAssignment(vaultPath, 'arch'), {
    version: 1,
    device_id: 'arch',
    profile: 'shared',
  });
  assert.equal(pluginProfileHash(saved), pluginProfileHash(await loadPluginProfile(vaultPath, 'shared')));
  assert.throws(() => normalizePluginSelector('gmail'), /plugin@marketplace/);

  await setPluginProfileAutoAdopt({ vaultPath, name: 'shared', enabled: true });
  assert.equal((await loadPluginProfile(vaultPath, 'shared')).auto_adopt, true);
});

test('profile membership respects assignment, portability, live inventory and explicit removal', () => {
  const flags = [false, true];
  for (const provider of ['claude', 'codex']) {
    for (const auto_adopt of flags) for (const selected of flags) for (const assigned of flags) {
      for (const removed of flags) for (const enabled of flags) for (const portable of flags) {
        const selector = 'example@custom';
        const plugin = { selector, marketplace: 'custom', enabled, portable };
        const profile = { name: 'shared', provider, auto_adopt, plugins: selected ? [selector] : [] };
        const options = {
          assignments: [{ device_id: 'local', profile: assigned ? 'shared' : 'other' }],
          states: [{ device_id: 'local', installed: [plugin, plugin] }],
          deviceId: 'local',
          removed: removed ? [selector] : [],
        };
        for (const installed of [null, [], [plugin]]) {
          const effective = effectivePluginProfile(profile, { ...options, installed });
          const adopted = auto_adopt && assigned && enabled && portable && installed?.length !== 0;
          assert.deepEqual(effective.plugins, !removed && (selected || adopted) ? [selector] : [],
            JSON.stringify({ profile, options, installed }));
        }
      }
    }
  }
});

test('plugin sync installs only missing selections and preserves extra plugins', async (t) => {
  const deviceId = 'devbox';
  const { vaultPath } = await seedAssignedProfile(t, [deviceId], {
    plugins: ['gmail@openai-curated', 'github@openai-curated'],
  });

  const installed = ['github@openai-curated', 'vercel@openai-curated']
    .map((pluginId) => ({ pluginId, version: '1.0.0', enabled: true }));
  const codex = fakeCodex(installed, (pluginId) => ({
    pluginId, version: '0.1.3', enabled: true, authPolicy: 'ON_USE',
  }));

  const state = await syncPlugins({ vaultPath, deviceId, ...codex });

  assert.deepEqual(installCalls(codex), [['plugin', 'add', 'gmail@openai-curated', '--json']]);
  assert.equal(codex.calls.some(({ args }) => args.includes('remove')), false);
  assert.equal(state.applied_profile, 'shared');
  assert.deepEqual(state.missing, []);
  assert.deepEqual(state.disabled, []);
  assert.equal(state.installed.some(({ selector }) => selector === 'vercel@openai-curated'), true);
  assert.equal(state.available, true);
  assert.deepEqual(state.errors, []);
  assert.deepEqual(await loadPluginState(vaultPath, deviceId), {
    version: 1,
    device_id: deviceId,
    provider: 'codex',
    profile: 'shared',
    profile_hash: state.profile_hash,
    applied_profile: 'shared',
    applied_profile_hash: state.profile_hash,
    installed: curatedReportEntries('github', 'gmail', 'vercel'),
    missing: [],
    disabled: [],
  });
});

test('plugin reports ignore package updates and product-managed inventory', async (t) => {
  const deviceId = 'mac';
  const pluginId = 'github@openai-curated';
  const { vaultPath } = await seedAssignedProfile(t, [deviceId], { plugins: [pluginId] });
  const publish = (installed) => syncPlugins({
    vaultPath, deviceId, commandAvailable: async () => true,
    runCommand: async () => codexInventory(installed),
  });
  await publish([{ pluginId }]);
  const first = await loadPluginState(vaultPath, deviceId);
  for (const version of ['1.0.0', '2.1.0-beta']) {
    for (const authPolicy of ['ON_INSTALL', 'ON_USE']) {
      for (const bundled of [[], ['sites@openai-bundled'], ['sites@openai-primary-runtime', 'tools@openai-bundled']]) {
        await publish([pluginId, ...bundled].map((id) => ({ pluginId: id, version, authPolicy })));
        assert.deepEqual(await loadPluginState(vaultPath, deviceId), first);
      }
    }
  }
  assert.deepEqual(first.installed, curatedReportEntries('github'));
});

test('auto-adopted plugins propagate from any assigned device without rewriting the profile', async (t) => {
  const { vaultPath } = await seedAssignedProfile(t, ['mac', 'vps'], {
    plugins: ['github@openai-curated'], autoAdopt: true,
  });

  const vps = fakeCodex([
    'github@openai-curated',
    'notion@openai-curated',
    'sites@openai-bundled',
  ]);
  const mac = fakeCodex(['github@openai-curated']);

  const vpsState = await syncPlugins({ vaultPath, deviceId: 'vps', ...vps });
  const macState = await syncPlugins({ vaultPath, deviceId: 'mac', ...mac });

  assert.deepEqual(installCalls(vps), []);
  assert.deepEqual(installCalls(mac).map((args) => args[2]), ['notion@openai-curated']);
  assert.equal(vpsState.profile_hash, macState.profile_hash);
  assert.deepEqual((await loadPluginProfile(vaultPath, 'shared')).plugins, [
    'github@openai-curated',
  ]);
});

test('plugin sync reports disabled selections without deleting or reinstalling them', async (t) => {
  const deviceId = 'mac';
  const { vaultPath } = await seedAssignedProfile(t, [deviceId], { plugins: ['gmail@openai-curated'] });
  const codex = fakeCodex([{ pluginId: 'gmail@openai-curated', enabled: false }]);
  const state = await syncPlugins({ vaultPath, deviceId, ...codex });

  assert.deepEqual(codex.calls.map(({ args }) => args), [['plugin', 'list', '--json']]);
  assert.equal(state.applied_profile, null);
  assert.deepEqual(state.missing, []);
  assert.deepEqual(state.disabled, ['gmail@openai-curated']);
});

test('plugin sync never writes raw authentication failures to the vault', async (t) => {
  const deviceId = 'vps';
  const { vaultPath } = await seedAssignedProfile(t, [deviceId], { plugins: ['gmail@openai-curated'] });
  const codex = fakeCodex([], () => { throw new Error('OAuth device code SECRET-123'); });
  const state = await syncPlugins({ vaultPath, deviceId, ...codex });

  assert.deepEqual(state.errors, [
    'Could not install gmail@openai-curated; install or authenticate it from Codex /plugins',
  ]);
  const reported = await loadPluginState(vaultPath, deviceId);
  assert.equal(JSON.stringify(reported).includes('SECRET-123'), false);
  assert.equal(Object.hasOwn(reported, 'errors'), false);
});

const reportedSelectors = ['github@openai-curated', 'notion@openai-curated'];
for (const { title, deviceId = 'vps', priorReport = true, malformedPayloads } of [
  { title: 'failed inspection leaves the last durable report unchanged' },
  {
    title: 'malformed plugin inventories preserve the last report and auto-adopted selections',
    malformedPayloads: [
      null,
      {},
      { installed: null },
      { installed: {} },
      { installed: [{}] },
      { installed: [{ pluginId: 'github@openai-curated' }, {}] },
    ],
  },
  { title: 'failed first inspection does not create a device report', deviceId: 'new-device', priorReport: false },
]) {
  test(title, async (t) => {
    const { vaultPath, profile, assignments } = await seedAssignedProfile(t, [deviceId], {
      plugins: ['github@openai-curated'], autoAdopt: priorReport,
    });
    const options = { vaultPath, deviceId };
    if (priorReport) {
      const installed = reportedSelectors.map((pluginId) => ({ pluginId, enabled: true }));
      await syncPlugins({
        ...options,
        commandAvailable: async () => true,
        runCommand: async () => codexInventory(installed),
      });
    }
    const reported = priorReport ? await loadPluginState(vaultPath, deviceId) : null;
    const reportPath = pluginStatePath(vaultPath, deviceId);
    const reportBytes = priorReport ? await readFile(reportPath) : null;
    const error = malformedPayloads ? 'Could not inspect Codex plugins on this device' : 'Codex CLI is not installed';

    for (const payload of malformedPayloads ?? [undefined]) {
      const calls = [];
      const state = await syncPlugins({
        ...options,
        commandAvailable: async () => Boolean(malformedPayloads),
        runCommand: async (_command, args) => {
          calls.push(args);
          return { stdout: JSON.stringify(payload) };
        },
      });
      assert.equal(state.available, false, JSON.stringify(payload));
      assert.deepEqual(state.errors, [error]);
      assert.deepEqual(calls, malformedPayloads ? [['plugin', 'list', '--json']] : []);
      assert.deepEqual(await loadPluginState(vaultPath, deviceId), reported);
      if (priorReport) assert.deepEqual(await readFile(reportPath), reportBytes);
      else await assert.rejects(readFile(reportPath), { code: 'ENOENT' });
      if (priorReport && !malformedPayloads) {
        assert.deepEqual(state.installed.map(({ selector }) => selector), reportedSelectors);
        assert.equal(Object.hasOwn(reported, 'available'), false);
        assert.equal(Object.hasOwn(reported, 'errors'), false);
      }
    }
    if (malformedPayloads) {
      assert.deepEqual(effectivePluginProfile(profile, {
        assignments,
        states: [await loadPluginState(vaultPath, deviceId)],
      }).plugins, reportedSelectors);
    }
  });
}

test('devices without a plugin assignment remain unmanaged', async () => {
  const vaultPath = await tempDir();
  let inspected = false;
  const state = await syncPlugins({
    vaultPath,
    deviceId: 'unmanaged',
    commandAvailable: async () => {
      inspected = true;
      return true;
    },
  });

  assert.equal(state, null);
  assert.equal(inspected, false);
});
