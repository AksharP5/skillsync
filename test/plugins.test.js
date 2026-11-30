import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  assignPluginProfile,
  effectivePluginProfile,
  importablePluginSelectors,
  loadPluginAssignment,
  loadPluginProfile,
  loadPluginState,
  normalizePluginList,
  normalizePluginSelector,
  pluginProfileHash,
  pluginStatePath,
  savePluginProfile,
  setPluginProfileAutoAdopt,
  syncPlugins,
} from '../src/core/plugins.js';

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'skillsync-plugins-test-'));
}

test('plugin sync adopts only readable reports for the device named by the file', async (t) => {
  const vaultPath = await tempDir();
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const deviceId = 'local';
  const otherDeviceId = 'other';
  const selected = 'demo@local';
  const discovered = 'extra@local';
  const options = { vaultPath, commandAvailable: async () => true };
  const list = (selectors) => ({
    stdout: JSON.stringify({ installed: selectors.map((pluginId) => ({ pluginId })) }),
  });
  await savePluginProfile({ vaultPath, name: 'shared', plugins: [selected] });
  await assignPluginProfile({ vaultPath, deviceId, profile: 'shared' });
  await assignPluginProfile({ vaultPath, deviceId: otherDeviceId, profile: 'shared' });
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
  const vaultPath = await tempDir();
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const deviceId = 'local';
  await savePluginProfile({ vaultPath, name: 'shared', plugins: ['demo@local'] });
  await assignPluginProfile({ vaultPath, deviceId, profile: 'shared' });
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
    version: '1.0.0',
    enabled: true,
    auth_policy: 'ON_USE',
  });
});

test('plugin profiles are normalized and assigned per device', async () => {
  const vaultPath = await tempDir();
  const saved = await savePluginProfile({
    vaultPath,
    name: 'shared',
    plugins: [
      'gmail@openai-curated',
      'github@openai-curated',
      'gmail@openai-curated',
    ],
  });
  await assignPluginProfile({ vaultPath, deviceId: 'arch', profile: 'shared' });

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

test('plugin sync installs only missing selections and preserves extra plugins', async () => {
  const vaultPath = await tempDir();
  const deviceId = 'devbox';
  await savePluginProfile({
    vaultPath,
    name: 'shared',
    plugins: [
      'gmail@openai-curated',
      'github@openai-curated',
    ],
  });
  await assignPluginProfile({ vaultPath, deviceId, profile: 'shared' });

  const installed = [
    {
      pluginId: 'github@openai-curated',
      version: '1.0.0',
      enabled: true,
    },
    {
      pluginId: 'vercel@openai-curated',
      version: '1.0.0',
      enabled: true,
    },
  ];
  const calls = [];
  const runCommand = async (command, args, options) => {
    calls.push({ command, args, options });
    if (args[1] === 'list') {
      return { stdout: JSON.stringify({ installed }), stderr: '', code: 0 };
    }
    if (args[1] === 'add') {
      installed.push({
        pluginId: args[2],
        version: '0.1.3',
        enabled: true,
        authPolicy: 'ON_USE',
      });
      return { stdout: '{}', stderr: '', code: 0 };
    }
    throw new Error(`Unexpected Codex command: ${args.join(' ')}`);
  };

  const state = await syncPlugins({
    vaultPath,
    deviceId,
    commandAvailable: async () => true,
    runCommand,
  });

  assert.deepEqual(
    calls.filter(({ args }) => args[1] === 'add').map(({ args }) => args),
    [['plugin', 'add', 'gmail@openai-curated', '--json']],
  );
  assert.equal(calls.some(({ args }) => args.includes('remove')), false);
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
    installed: [
      {
        selector: 'github@openai-curated',
        name: 'github',
        marketplace: 'openai-curated',
        enabled: true,
      },
      {
        selector: 'gmail@openai-curated',
        name: 'gmail',
        marketplace: 'openai-curated',
        enabled: true,
      },
      {
        selector: 'vercel@openai-curated',
        name: 'vercel',
        marketplace: 'openai-curated',
        enabled: true,
      },
    ],
    missing: [],
    disabled: [],
  });
});

test('plugin reports ignore package updates and product-managed inventory', async (t) => {
  const vaultPath = await tempDir();
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const deviceId = 'mac';
  const pluginId = 'github@openai-curated';
  await savePluginProfile({ vaultPath, name: 'shared', plugins: [pluginId] });
  await assignPluginProfile({ vaultPath, deviceId, profile: 'shared' });
  const publish = (installed) => syncPlugins({
    vaultPath, deviceId, commandAvailable: async () => true,
    runCommand: async () => ({ stdout: JSON.stringify({ installed }) }),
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
  assert.deepEqual(first.installed, [{
    selector: 'github@openai-curated',
    name: 'github',
    marketplace: 'openai-curated',
    enabled: true,
  }]);
});

test('auto-adopted plugins propagate from any assigned device without rewriting the profile', async () => {
  const vaultPath = await tempDir();
  await savePluginProfile({
    vaultPath,
    name: 'shared',
    plugins: ['github@openai-curated'],
    autoAdopt: true,
  });
  await assignPluginProfile({ vaultPath, deviceId: 'mac', profile: 'shared' });
  await assignPluginProfile({ vaultPath, deviceId: 'vps', profile: 'shared' });

  const runner = (initial) => {
    const installed = initial.map((pluginId) => ({ pluginId, enabled: true }));
    const added = [];
    return {
      added,
      runCommand: async (_command, args) => {
        if (args[1] === 'list') {
          return { stdout: JSON.stringify({ installed }), stderr: '', code: 0 };
        }
        added.push(args[2]);
        installed.push({ pluginId: args[2], enabled: true });
        return { stdout: '{}', stderr: '', code: 0 };
      },
    };
  };
  const vps = runner([
    'github@openai-curated',
    'notion@openai-curated',
    'sites@openai-bundled',
  ]);
  const vpsState = await syncPlugins({
    vaultPath,
    deviceId: 'vps',
    commandAvailable: async () => true,
    runCommand: vps.runCommand,
  });
  const mac = runner(['github@openai-curated']);
  const macState = await syncPlugins({
    vaultPath,
    deviceId: 'mac',
    commandAvailable: async () => true,
    runCommand: mac.runCommand,
  });

  assert.deepEqual(vps.added, []);
  assert.deepEqual(mac.added, ['notion@openai-curated']);
  assert.equal(vpsState.profile_hash, macState.profile_hash);
  assert.deepEqual((await loadPluginProfile(vaultPath, 'shared')).plugins, [
    'github@openai-curated',
  ]);
});

test('plugin sync reports disabled selections without deleting or reinstalling them', async () => {
  const vaultPath = await tempDir();
  const deviceId = 'mac';
  await savePluginProfile({
    vaultPath,
    name: 'shared',
    plugins: ['gmail@openai-curated'],
  });
  await assignPluginProfile({ vaultPath, deviceId, profile: 'shared' });
  const calls = [];
  const state = await syncPlugins({
    vaultPath,
    deviceId,
    commandAvailable: async () => true,
    runCommand: async (_command, args) => {
      calls.push(args);
      return {
        stdout: JSON.stringify({
          installed: [{
            pluginId: 'gmail@openai-curated',
            enabled: false,
          }],
        }),
        stderr: '',
        code: 0,
      };
    },
  });

  assert.deepEqual(calls, [['plugin', 'list', '--json']]);
  assert.equal(state.applied_profile, null);
  assert.deepEqual(state.missing, []);
  assert.deepEqual(state.disabled, ['gmail@openai-curated']);
});

test('plugin sync never writes raw authentication failures to the vault', async () => {
  const vaultPath = await tempDir();
  const deviceId = 'vps';
  await savePluginProfile({
    vaultPath,
    name: 'shared',
    plugins: ['gmail@openai-curated'],
  });
  await assignPluginProfile({ vaultPath, deviceId, profile: 'shared' });
  const state = await syncPlugins({
    vaultPath,
    deviceId,
    commandAvailable: async () => true,
    runCommand: async (_command, args) => {
      if (args[1] === 'list') {
        return { stdout: '{"installed":[]}', stderr: '', code: 0 };
      }
      throw new Error('OAuth device code SECRET-123');
    },
  });

  assert.deepEqual(state.errors, [
    'Could not install gmail@openai-curated; install or authenticate it from Codex /plugins',
  ]);
  const reported = await loadPluginState(vaultPath, deviceId);
  assert.equal(JSON.stringify(reported).includes('SECRET-123'), false);
  assert.equal(Object.hasOwn(reported, 'errors'), false);
});

test('failed inspection leaves the last durable report unchanged', async () => {
  const vaultPath = await tempDir();
  const deviceId = 'vps';
  await savePluginProfile({
    vaultPath,
    name: 'shared',
    plugins: ['github@openai-curated'],
    autoAdopt: true,
  });
  await assignPluginProfile({ vaultPath, deviceId, profile: 'shared' });
  await syncPlugins({
    vaultPath,
    deviceId,
    commandAvailable: async () => true,
    runCommand: async () => ({
      stdout: JSON.stringify({
        installed: [
          { pluginId: 'github@openai-curated', enabled: true },
          { pluginId: 'notion@openai-curated', enabled: true },
        ],
      }),
      stderr: '',
      code: 0,
    }),
  });
  const reported = await loadPluginState(vaultPath, deviceId);

  const state = await syncPlugins({
    vaultPath,
    deviceId,
    commandAvailable: async () => false,
  });

  assert.equal(state.available, false);
  assert.deepEqual(state.errors, ['Codex CLI is not installed']);
  assert.deepEqual(state.installed.map(({ selector }) => selector), [
    'github@openai-curated',
    'notion@openai-curated',
  ]);
  assert.deepEqual(await loadPluginState(vaultPath, deviceId), reported);
  assert.equal(Object.hasOwn(reported, 'available'), false);
  assert.equal(Object.hasOwn(reported, 'errors'), false);
});

test('malformed plugin inventories preserve the last report and auto-adopted selections', async (t) => {
  const vaultPath = await tempDir();
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const deviceId = 'vps';
  const profile = await savePluginProfile({
    vaultPath,
    name: 'shared',
    plugins: ['github@openai-curated'],
    autoAdopt: true,
  });
  const assignment = await assignPluginProfile({ vaultPath, deviceId, profile: 'shared' });
  await syncPlugins({
    vaultPath,
    deviceId,
    commandAvailable: async () => true,
    runCommand: async () => ({
      stdout: JSON.stringify({
        installed: [
          { pluginId: 'github@openai-curated', enabled: true },
          { pluginId: 'notion@openai-curated', enabled: true },
        ],
      }),
    }),
  });
  const reported = await loadPluginState(vaultPath, deviceId);

  for (const payload of [
    null,
    {},
    { installed: null },
    { installed: {} },
    { installed: [{}] },
    { installed: [{ pluginId: 'github@openai-curated' }, {}] },
  ]) {
    const calls = [];
    const state = await syncPlugins({
      vaultPath,
      deviceId,
      commandAvailable: async () => true,
      runCommand: async (_command, args) => {
        calls.push(args);
        return { stdout: JSON.stringify(payload) };
      },
    });

    assert.equal(state.available, false, JSON.stringify(payload));
    assert.deepEqual(state.errors, ['Could not inspect Codex plugins on this device']);
    assert.deepEqual(calls, [['plugin', 'list', '--json']]);
    assert.deepEqual(await loadPluginState(vaultPath, deviceId), reported);
  }
  assert.deepEqual(effectivePluginProfile(profile, {
    assignments: [assignment],
    states: [await loadPluginState(vaultPath, deviceId)],
  }).plugins, ['github@openai-curated', 'notion@openai-curated']);
});

test('failed first inspection does not create a device report', async () => {
  const vaultPath = await tempDir();
  const deviceId = 'new-device';
  await savePluginProfile({
    vaultPath,
    name: 'shared',
    plugins: ['github@openai-curated'],
  });
  await assignPluginProfile({ vaultPath, deviceId, profile: 'shared' });

  const state = await syncPlugins({
    vaultPath,
    deviceId,
    commandAvailable: async () => false,
  });

  assert.equal(state.available, false);
  assert.deepEqual(state.errors, ['Codex CLI is not installed']);
  assert.equal(await loadPluginState(vaultPath, deviceId), null);
});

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
