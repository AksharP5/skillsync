import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadConfig, saveConfig } from '../src/core/config.js';

async function saveWithUmask(config, configPath, mask) {
  const previous = process.umask(mask);
  try {
    await saveConfig(config, configPath);
  } finally {
    process.umask(previous);
  }
}

test('saving config preserves permissions and writes through every link in the chain', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-config-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dotfile = path.join(root, 'dotfiles', 'skillsync.json');
  const configPath = path.join(root, '.config', 'skillsync', 'config.json');
  await mkdir(path.dirname(dotfile), { recursive: true });
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(dotfile, JSON.stringify({ version: 1, repoPath: '/old/vault', deviceId: 'laptop' }));
  let destination = dotfile;
  const links = new Map();
  for (let depth = 0; depth <= 4; depth++) {
    if (depth) {
      const link = `${configPath}-${depth}`;
      const target = depth % 2 ? destination : path.relative(path.dirname(link), destination);
      await symlink(target, link);
      links.set(link, target);
      destination = link;
    }

    const repoPath = path.join(root, `vault-${depth}`);
    const mode = depth % 2 ? 0o640 : 0o600;
    const mask = depth % 2 ? 0o077 : 0o022;
    await chmod(dotfile, mode);
    await saveWithUmask({ repoPath, deviceId: 'laptop' }, destination, mask);
    assert.equal(JSON.parse(await readFile(dotfile, 'utf8')).repoPath, repoPath);
    assert.equal((await stat(dotfile)).mode & 0o777, mode);
    for (const [linkPath, target] of links) {
      assert.equal(await readlink(linkPath), target);
      assert.equal((await loadConfig(linkPath)).repoPath, repoPath);
    }
  }

  await rm(dotfile);
  for (const linkPath of links.keys()) {
    await assert.rejects(saveConfig({ deviceId: 'laptop' }, linkPath), { code: 'ENOENT' });
  }
  for (const [linkPath, target] of links) assert.equal(await readlink(linkPath), target);
  await assert.rejects(readFile(dotfile), { code: 'ENOENT' });
});

test('a newly saved config honors the umask', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-config-mode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const mask of [0o077, 0o027, 0o022]) {
    const configPath = path.join(root, String(mask), 'config.json');
    await saveWithUmask({ deviceId: 'laptop' }, configPath, mask);
    assert.equal((await stat(configPath)).mode & 0o777, 0o666 & ~mask);
  }
});
