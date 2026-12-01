import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  assignPluginProfile, loadPluginProfile, pluginProfileHash, pluginProfilePath, pluginStatePath,
  savePluginProfile, syncPlugins,
} from '../src/core/plugins.js';

const exec = promisify(execFile);
const [vaultPath, input, reportAgent] = process.argv.slice(2);
const name = 'shared';
const agent = reportAgent || 'claude';
const reporter = 'reporter';
const locales = ['en_US.UTF-8', 'sv_SE.UTF-8'];
const unicode = [
  ['cafe\u0301', 'test/nfd'], ['café', 'test/nfc'], ['zeta', 'test/zeta'], ['älg', 'test/alg'],
];

function runInLocale(vault, locale, entries, ...args) {
  return exec(process.execPath, [fileURLToPath(import.meta.url), vault, JSON.stringify(entries), ...args], {
    env: { ...process.env, LANG: locale, LC_ALL: locale }, timeout: 20_000,
  });
}

if (input) {
  const entries = JSON.parse(input);
  const plugins = entries.map(([marketplace]) => 'notes@' + marketplace);
  await savePluginProfile({ vaultPath, name, agent, plugins, marketplaces: Object.fromEntries(entries) });
  if (reportAgent) {
    await assignPluginProfile({ vaultPath, deviceId: reporter, profile: name, agent });
    const installed = agent === 'codex'
      ? { installed: plugins.map((pluginId) => ({ pluginId })) }
      : plugins.map((id) => ({ id, scope: 'user' }));
    const markets = entries.map(([marketplace, repo]) => ({ name: marketplace, source: 'github', repo }));
    const state = await syncPlugins({
      vaultPath, deviceId: reporter, agent, claudeConfigDir: vaultPath,
      commandAvailable: async (command) => command === agent,
      runCommand: async (_command, args) => ({
        stdout: JSON.stringify(args[1] === 'list' ? installed : markets),
      }),
    });
    assert.equal(state.available, true);
    assert.equal(state.applied_profile, name);
  } else {
    console.log(pluginProfileHash(await loadPluginProfile(vaultPath, name, agent)));
  }
} else {
  test('Claude marketplace profiles keep their bytes and hash across locales and input orders', async (t) => {
    const vault = await mkdtemp(path.join(tmpdir(), 'skillsync-plugin-collation-'));
    t.after(() => rm(vault, { recursive: true, force: true }));
    const profilePath = pluginProfilePath(vault, name, agent);
    const save = async (locale, entries) => {
      const { stdout } = await runInLocale(vault, locale, entries);
      return { bytes: await readFile(profilePath), hash: stdout.trim() };
    };

    const ascii = [['zeta-tools', 'test/zeta'], ['acme-tools', 'test/acme']];
    const original = await save('en_US.UTF-8', [...unicode].reverse());
    const contents = JSON.parse(original.bytes);
    assert.deepEqual(Object.entries(contents.marketplaces), unicode);

    for (const locale of locales) {
      for (const order of [unicode, [...unicode].reverse()]) {
        assert.deepEqual(await save(locale, order), original);
      }
      assert.equal((await save(locale, ascii)).hash,
        'sha256:e955502fb55631e42094e9ac380d4735e1fea86c4994748e8266076e4b074586');
    }

    const changed = [['cafe\u0301', 'test/changed-source'], ...unicode.slice(1)];
    const edited = await save('sv_SE.UTF-8', changed);
    assert.notEqual(edited.hash, original.hash);
    assert.deepEqual(JSON.parse(edited.bytes), { ...contents, marketplaces: Object.fromEntries(changed) });
  });

  for (const provider of ['codex', 'claude']) {
    test(provider + ' leaves an unchanged published inventory alone across locales and input orders', async (t) => {
      const vault = await mkdtemp(path.join(tmpdir(), 'skillsync-plugin-report-'));
      t.after(() => rm(vault, { recursive: true, force: true }));
      const file = pluginStatePath(vault, reporter, provider);
      await runInLocale(vault, locales[1], unicode, provider);
      const initial = await readFile(file);
      const { installed, marketplaces } = JSON.parse(initial);
      assert.deepEqual(installed.map(({ selector }) => selector), unicode.map(([name]) => 'notes@' + name));
      if (provider === 'claude') assert.deepEqual(Object.entries(marketplaces), unicode);
      const timestamp = new Date('2000-01-01T00:00:00Z');
      await utimes(file, timestamp, timestamp);

      for (const locale of locales) {
        await runInLocale(vault, locale, [...unicode].reverse(), provider);
        assert.equal((await stat(file)).mtimeMs, timestamp.getTime());
        assert.deepEqual(await readFile(file), initial);
      }
    });
  }
}
