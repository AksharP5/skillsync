import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { loadPluginProfile, pluginProfileHash, pluginProfilePath, savePluginProfile } from '../src/core/plugins.js';

const exec = promisify(execFile);
const [vaultPath, input] = process.argv.slice(2);
const name = 'shared';
const agent = 'claude';

if (input) {
  const entries = JSON.parse(input);
  const plugins = entries.map(([marketplace]) => 'notes@' + marketplace);
  await savePluginProfile({ vaultPath, name, agent, plugins, marketplaces: Object.fromEntries(entries) });
  console.log(pluginProfileHash(await loadPluginProfile(vaultPath, name, agent)));
} else {
  test('Claude marketplace profiles keep their bytes and hash across locales and input orders', async (t) => {
    const vault = await mkdtemp(path.join(tmpdir(), 'skillsync-plugin-collation-'));
    t.after(() => rm(vault, { recursive: true, force: true }));
    const profilePath = pluginProfilePath(vault, name, agent);
    const save = async (locale, entries) => {
      const { stdout } = await exec(process.execPath, [fileURLToPath(import.meta.url), vault, JSON.stringify(entries)], {
        env: { ...process.env, LANG: locale, LC_ALL: locale }, timeout: 20_000,
      });
      return { bytes: await readFile(profilePath), hash: stdout.trim() };
    };

    const ascii = [['zeta-tools', 'test/zeta'], ['acme-tools', 'test/acme']];
    const unicode = [
      ['cafe\u0301', 'test/nfd'], ['café', 'test/nfc'], ['zeta', 'test/zeta'], ['älg', 'test/alg'],
    ];
    const original = await save('en_US.UTF-8', [...unicode].reverse());
    const contents = JSON.parse(original.bytes);
    assert.deepEqual(Object.entries(contents.marketplaces), unicode);

    for (const locale of ['en_US.UTF-8', 'sv_SE.UTF-8']) {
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
}
