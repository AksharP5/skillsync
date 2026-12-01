import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { exists, writeJson } from '../src/core/fs.js';
import { git } from '../src/core/git.js';
import { generateGroups } from '../src/core/groups.js';
import { saveRegistry } from '../src/core/registry.js';

const execFileAsync = promisify(execFile);
const cliPath = path.resolve('src/cli.js');

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'skillsync-pack-list-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = path.join(home, 'vault');
  await git(['init', vault]);
  const configPath = path.join(home, '.config', 'skillsync', 'config.json');
  await writeJson(configPath, { repoPath: vault, deviceId: 'test-device' });
  return {
    vault,
    cli: (...args) => execFileAsync(process.execPath, [cliPath, 'pack', ...args], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') },
    }),
  };
}

test('listing packs preserves vault documents and manifests until explicit regeneration', async (t) => {
  const { vault, cli } = await fixture(t);
  await saveRegistry(vault, { skills: { example: {} } });
  await writeJson(path.join(vault, 'groups.json'), { packs: { starter: ['example'] } });
  await generateGroups({ vaultPath: vault });
  await writeFile(path.join(vault, 'README.md'), '# My vault notes\n');
  await writeFile(path.join(vault, 'groups', 'starter.md'), '# My pack notes\n');
  const files = ['README.md', 'GROUPS.md', 'groups.json', 'groups/starter.md', 'packs/starter.json'];
  const documents = () => Promise.all(files.map((file) => readFile(path.join(vault, file))));
  for (const packs of [{ starter: [] }, {}, { replacement: ['example'] }]) {
    await writeJson(path.join(vault, 'groups.json'), { packs });
    const before = await documents();

    assert.equal((await cli('list')).stdout, 'starter\t1 skills\tStarter\n');
    assert.deepEqual(await documents(), before);
    assert.deepEqual(await readdir(path.join(vault, 'packs')), ['starter.json']);
  }

  await generateGroups({ vaultPath: vault });
  assert.deepEqual(await readdir(path.join(vault, 'packs')), ['replacement.json']);
  assert.equal((await cli('list')).stdout, 'replacement\t1 skills\tReplacement\n');
});

test('listing an empty vault does not initialize generated or device state', async (t) => {
  const { vault, cli } = await fixture(t);

  assert.equal((await cli('list')).stdout, '');
  assert.deepEqual(await readdir(vault), ['.git']);
});

test('listing existing packs works in a read-only vault', {
  skip: !process.getuid || process.getuid() === 0,
}, async (t) => {
  const { vault, cli } = await fixture(t);
  const packs = path.join(vault, 'packs');
  await mkdir(packs);
  await writeJson(path.join(packs, 'manual.json'), { name: 'manual', skills: ['example'] });
  await chmod(vault, 0o555);
  try {
    assert.equal((await cli('list')).stdout, 'manual\t1 skills\t\n');
    assert.deepEqual((await readdir(vault)).sort(), ['.git', 'packs']);
  } finally {
    await chmod(vault, 0o755);
  }
});

test('manual packs accept filesystem aliases and exact names without valid group config', async (t) => {
  const { vault, cli } = await fixture(t);
  const packs = path.join(vault, 'packs');
  const manifest = path.join(packs, 'café.json');
  const show = 'café (1 skills)\n- example\n';
  await writeJson(manifest, { name: 'café', skills: ['example'] });
  for (const alias of ['cafe\u0301', 'CAFÉ']) {
    if (await exists(path.join(packs, `${alias}.json`))) {
      assert.equal((await cli('show', alias)).stdout, show);
    } else {
      await assert.rejects(() => cli('show', alias), /Pack not found/);
    }
  }

  await writeFile(path.join(vault, 'groups.json'), '{invalid');
  assert.equal((await cli('show', 'café')).stdout, show);
  assert.equal((await cli('list')).stdout, 'café\t1 skills\t\n');

  for (const name of [null, 42, '../other']) {
    await writeJson(manifest, { name, skills: ['example'] });
    await assert.rejects(() => cli('show', 'café'), /Invalid pack manifest: .*Pack name must be/);
  }
});

test('pack lookup distinguishes filesystem aliases and separate hard links', async (t) => {
  const { vault, cli } = await fixture(t);
  const packs = path.join(vault, 'packs');
  const pack = path.join(packs, 'manual.json');
  const alias = path.join(packs, 'Manual.json');
  const show = 'manual (1 skills)\n- example\n';
  await writeJson(pack, { name: 'manual', skills: ['example'] });
  await link(pack, path.join(vault, 'outside-packs.json'));

  const aliased = await exists(alias);
  if (aliased) {
    assert.equal((await cli('show', 'Manual')).stdout, show);
    await link(pack, path.join(packs, 'other.json'));
  } else {
    await assert.rejects(() => cli('show', 'Manual'), /Pack not found/);
    await link(pack, alias);
  }

  await assert.rejects(() => cli('show', 'Manual'), /Pack name mismatch/);
  assert.equal((await cli('show', 'manual')).stdout, show);
  const { stdout, stderr } = await cli('list');
  assert.equal(stdout, 'manual\t1 skills\t\n');
  assert.match(stderr, /Skipping pack name mismatch/);
});
