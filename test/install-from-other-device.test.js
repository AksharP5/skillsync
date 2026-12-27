import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { cliEnv, runCli, writeCliConfig } from '../test-support/cli.js';
import { seedReadmeVault } from '../test-support/git-vault.js';
import { writeNamedSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { writeJson } from '../src/core/fs.js';
import { git } from '../src/core/git.js';
import { loadPluginAssignment, savePluginProfile } from '../src/core/plugins.js';

async function twoDevices(t) {
  const root = await tempDir(t, 'skillsync-install-other-');
  const remote = path.join(root, 'remote.git');
  const homes = { desktop: path.join(root, 'desktop'), laptop: path.join(root, 'laptop') };
  const vaults = { desktop: path.join(homes.desktop, 'vault'), laptop: path.join(homes.laptop, 'vault') };
  await seedReadmeVault(vaults.desktop, remote);
  await mkdir(homes.laptop);
  await git(['clone', '--branch', 'main', remote, vaults.laptop]);
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const PATH = bin + path.delimiter + process.env.PATH;
  const run = (device, ...args) => runCli(homes[device], args, { env: cliEnv(homes[device], { PATH }) });
  for (const device of ['desktop', 'laptop']) {
    await writeCliConfig(homes[device], vaults[device], device);
    await run(device, 'target', 'add', 'claude', path.join(homes[device], '.claude', 'skills'));
    await run(device, 'sync');
  }
  const publish = async (name) => {
    const source = await writeNamedSkill(path.join(root, 'sources', name), name);
    await run('desktop', 'add', source, '--no-install');
  };
  const installed = (name) => readFile(path.join(homes.laptop, '.claude', 'skills', name, 'SKILL.md'), 'utf8');
  return { remote, vaults, run, publish, installed };
}

test('a device can use what another device just published without syncing first', async (t) => {
  const { vaults, run, publish, installed } = await twoDevices(t);
  await publish('notes');
  await run('laptop', 'install', 'notes', '--target', 'claude');
  assert.match(await installed('notes'), /name: notes/);

  await publish('packed');
  await writeJson(path.join(vaults.desktop, 'packs', 'kit.json'), { name: 'kit', skills: ['packed'] });
  await run('desktop', 'sync');
  await run('laptop', 'pack', 'install', 'kit', '--target', 'claude');
  assert.match(await installed('packed'), /name: packed/);

  await savePluginProfile({ vaultPath: vaults.desktop, name: 'later', plugins: ['one@tools'], agent: 'claude' });
  await run('desktop', 'sync');
  await run('laptop', 'plugins', 'use', 'later', '--agent', 'claude');
  assert.equal((await loadPluginAssignment(vaults.laptop, 'laptop', 'claude')).profile, 'later');
});

test('an unknown skill is still named when the vault remote is unreachable', async (t) => {
  const { remote, run, publish } = await twoDevices(t);
  await publish('notes');
  await assert.rejects(run('laptop', 'install', 'typo'), /Skill not found in vault: typo/);
  await rename(remote, `${remote}.away`);
  await assert.rejects(run('laptop', 'install', 'typo'), ({ stderr }) => {
    assert.match(stderr, /Could not check for changes from other devices: git fetch/);
    assert.match(stderr, /Skill not found in vault: typo/);
    return true;
  });
});
