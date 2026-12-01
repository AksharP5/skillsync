import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadConfig, saveConfig } from '../src/core/config.js';

test('saving through a config link chain preserves every link when its target exists or disappears', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-config-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dotfile = path.join(root, 'dotfiles', 'skillsync.json');
  const configPath = path.join(root, '.config', 'skillsync', 'config.json');
  await mkdir(path.dirname(dotfile), { recursive: true });
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(dotfile, JSON.stringify({ version: 1, repoPath: '/old/vault', deviceId: 'laptop' }));
  let previous = dotfile;
  const links = new Map();
  for (let depth = 1; depth <= 4; depth++) {
    const link = `${configPath}-${depth}`;
    const target = depth % 2 ? previous : path.relative(path.dirname(link), previous);
    await symlink(target, link);
    links.set(link, target);

    const repoPath = path.join(root, `vault-${depth}`);
    await saveConfig({ repoPath, deviceId: 'laptop' }, link);
    assert.equal(JSON.parse(await readFile(dotfile, 'utf8')).repoPath, repoPath);
    for (const [linkPath, target] of links) {
      assert.equal(await readlink(linkPath), target);
      assert.equal((await loadConfig(linkPath)).repoPath, repoPath);
    }
    previous = link;
  }

  await rm(dotfile);
  for (const linkPath of links.keys()) {
    await assert.rejects(saveConfig({ deviceId: 'laptop' }, linkPath), { code: 'ENOENT' });
  }
  for (const [linkPath, target] of links) assert.equal(await readlink(linkPath), target);
  await assert.rejects(readFile(dotfile), { code: 'ENOENT' });
});
