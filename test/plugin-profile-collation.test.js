import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { saveConfig } from '../src/core/config.js';
import { newDevice, saveDevice } from '../src/core/device.js';
import { git, run } from '../src/core/git.js';
import { pluginProfilePath, pluginStatePath } from '../src/core/plugins.js';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const pluginsUrl = new URL('../src/core/plugins.js', import.meta.url).href;
const publishProfile = `
import { assignPluginProfile, savePluginProfile, syncPlugins } from ${JSON.stringify(pluginsUrl)};
const { vaultPath, entries, publish } = JSON.parse(process.argv[1]);
const agent = 'claude';
const deviceId = 'reporter';
const plugins = entries.map(([name]) => 'notes@' + name);
await savePluginProfile({ vaultPath, name: 'shared', agent, plugins, marketplaces: Object.fromEntries(entries) });
if (publish) {
  await assignPluginProfile({ vaultPath, deviceId, profile: 'shared', agent });
  await syncPlugins({
    vaultPath, deviceId, agent,
    commandAvailable: async (command) => command === 'claude',
    runCommand: async (_command, args) => ({
      stdout: JSON.stringify(args[1] === 'list'
        ? plugins.map((id) => ({ id, scope: 'user', enabled: true }))
        : entries.map(([name, repo]) => ({ name, source: 'github', repo }))),
    }),
  });
}
`;

const locales = ['en_US.UTF-8', 'sv_SE.UTF-8'];
for (const { description, entries, orderedNames, legacyHash } of [
  {
    description: 'ordinary marketplace names',
    entries: [['zeta-tools', 'test/zeta'], ['acme-tools', 'test/acme']],
    orderedNames: ['acme-tools', 'zeta-tools'],
    legacyHash: 'sha256:e955502fb55631e42094e9ac380d4735e1fea86c4994748e8266076e4b074586',
  },
  {
    description: 'Unicode marketplace names',
    entries: [['älg', 'test/alg'], ['zeta', 'test/zeta'], ['café', 'test/nfc'], ['cafe\u0301', 'test/nfd']],
    orderedNames: ['cafe\u0301', 'café', 'zeta', 'älg'],
  },
]) {
  test('Claude plugin revisions keep the same report across locales and input orders for ' + description, async (t) => {
    const home = await mkdtemp(path.join(tmpdir(), 'skillsync-plugin-collation-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const vaultPath = path.join(home, 'vault');
    const configHome = path.join(home, '.config');
    const bin = path.join(home, 'bin');
    await mkdir(bin);
    for (const tool of ['git', 'sh']) {
      const { stdout } = await run('sh', ['-c', 'command -v "$1"', 'fixture', tool]);
      await symlink(stdout.trim(), path.join(bin, tool));
    }
    const env = {
      ...process.env, PATH: bin, HOME: home, XDG_CONFIG_HOME: configHome,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
    };
    await git(['init', '-q', vaultPath], home, { env });
    await saveDevice(vaultPath, newDevice('reporter'));
    await saveConfig({ repoPath: vaultPath, deviceId: 'observer' }, path.join(configHome, 'skillsync', 'config.json'));

    const node = (locale, cliArgs) => execFileAsync(process.execPath, cliArgs, {
      env: { ...env, LANG: locale, LC_ALL: locale }, cwd: home, timeout: 20_000,
    });
    const write = (locale, order, publish = false) => node(locale, [
      '--input-type=module', '-e', publishProfile, JSON.stringify({ vaultPath, entries: order, publish }),
    ]);
    const status = async (locale) => {
      const { stdout } = await node(locale, [cliPath, 'plugins', 'status', '--agent', 'claude']);
      return stdout.split('\n').find((line) => line.startsWith('- reporter:'));
    };

    await write(locales[0], entries, true);
    const profilePath = pluginProfilePath(vaultPath, 'shared', 'claude');
    const reportPath = pluginStatePath(vaultPath, 'reporter', 'claude');
    const profile = await readFile(profilePath);
    const report = await readFile(reportPath);
    assert.deepEqual(Object.keys(JSON.parse(profile).marketplaces), orderedNames);
    if (legacyHash) {
      assert.equal(JSON.parse(report).applied_profile_hash, legacyHash);
      await write(locales[1], [...entries].reverse(), true);
      assert.deepEqual(await readFile(reportPath), report);
    }

    for (const locale of locales) {
      for (const order of [entries, [...entries].reverse()]) {
        await write(locale, order);
        assert.deepEqual(await readFile(profilePath), profile);
        assert.equal(await status(locale), '- reporter: shared (applied; ' + entries.length + ' installed)');
      }
    }
    await write(locales[1], [[entries[0][0], 'test/changed-source'], ...entries.slice(1)]);
    for (const locale of locales) {
      assert.equal(await status(locale), '- reporter: shared (pending; ' + entries.length + ' installed)');
    }
    assert.deepEqual(await readFile(reportPath), report);
  });
}
