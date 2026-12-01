import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { saveConfig } from '../src/core/config.js';
import { git } from '../src/core/git.js';
import { globalInstructionsVaultPath } from '../src/core/instructions.js';
import { ensureVault } from '../src/core/registry.js';

const execute = promisify(execFile);
const cliPath = path.resolve('src/cli.js');
const permissionsRequired = { skip: !process.getuid || process.getuid() === 0 };

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-instruction-apply-'));
  const protectedDirectories = [];
  t.after(async () => {
    for (const directory of protectedDirectories) await chmod(directory, 0o755);
    await rm(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'home');
  const vaultPath = path.join(root, 'vault');
  const remote = path.join(root, 'remote.git');
  const env = {
    ...process.env, HOME: home, CODEX_HOME: path.join(home, '.codex'),
    XDG_CONFIG_HOME: path.join(home, '.config'), PATH: '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  await git(['init', '--bare', '-b', 'main', remote], root, { env });
  await git(['init', '-b', 'main', vaultPath], root, { env });
  await ensureVault(vaultPath);
  await git(['add', '.'], vaultPath, { env });
  await git(['commit', '-m', 'synthetic empty vault'], vaultPath, { env });
  await git(['remote', 'add', 'origin', remote], vaultPath, { env });
  await git(['push', '-u', 'origin', 'main'], vaultPath, { env });
  await saveConfig({ repoPath: vaultPath, deviceId: 'local' }, path.join(home, '.config/skillsync/config.json'));
  const cli = (...args) => execute(process.execPath, [cliPath, 'instructions', ...args], { cwd: root, env, timeout: 15000 });
  const protect = async (directory) => {
    protectedDirectories.push(directory);
    await chmod(directory, 0o555);
  };
  return { root, home, vaultPath, env, cli, protect };
}

async function write(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

const cursorHeader = '---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n';

for (const [failure, blocked, requested, projected] of [
  ['first Cursor cache write', 'cache', ['source', 'cursor'], []],
  ['destination after a completed AGENTS.md', 'plain', ['first', 'plain', 'source'], ['first']],
  ['destination between Cursor and Claude', 'plain', ['cursor', 'source', 'plain', 'claude'], ['cursor', 'source']],
  ['Cursor destination after Claude', 'cursor', ['claude', 'cursor', 'source'], ['claude']],
]) {
  test(`interrupted import preserves instructions after a failed ${failure}`,
    permissionsRequired, async (t) => {
      const { home, vaultPath, cli, protect } = await fixture(t);
      const paths = {
        source: path.join(home, '.codex/AGENTS.md'),
        first: path.join(home, 'first/AGENTS.md'),
        plain: path.join(home, 'blocked/AGENTS.md'),
        cursor: path.join(home, '.cursor/rules/skillsync.mdc'),
        claude: path.join(home, '.claude/CLAUDE.md'),
      };
      const original = {
        source: '# Selected complete instructions\n',
        first: '# First original\n',
        claude: '# Original standalone Claude instructions\n',
      };
      for (const name of requested) {
        if (original[name]) await write(paths[name], original[name]);
      }
      const cache = path.join(vaultPath, 'globals/cursor');
      const directory = blocked === 'cache' ? cache : path.dirname(paths[blocked]);
      await mkdir(directory, { recursive: true });
      await protect(directory);
      const args = ['import', '--name', 'new', '--from', paths.source,
        '--to', requested.map((name) => paths[name]).join(',')];

      const assertProjected = async (name) => {
        const cursor = name === 'cursor';
        const target = cursor ? path.join(cache, 'new.mdc') : globalInstructionsVaultPath(vaultPath, 'new');
        assert.equal((await lstat(paths[name])).isSymbolicLink(), true, name);
        assert.equal(await realpath(paths[name]), await realpath(target), name);
        assert.equal(await readFile(paths[name], 'utf8'), (cursor ? cursorHeader : '') + original.source, name);
      };

      await assert.rejects(cli(...args), (error) => error.code === 1
        && /EACCES/.test(error.stderr) && error.stderr.includes(directory));
      for (const name of requested) {
        const parent = path.dirname(paths[name]);
        if (projected.includes(name)) {
          await assertProjected(name);
          if (original[name]) {
            const saved = (await readdir(parent)).filter((file) => file.includes('.skillsync-backup-'));
            assert.equal(saved.length, 1, name);
            assert.equal(await readFile(path.join(parent, saved[0]), 'utf8'), original[name], name);
          }
        } else if (original[name]) {
          assert.equal((await lstat(paths[name])).isFile(), true, name);
          assert.equal(await readFile(paths[name], 'utf8'), original[name], name);
          assert.deepEqual(await readdir(parent), [path.basename(paths[name])], name);
        } else {
          await assert.rejects(lstat(paths[name]), { code: 'ENOENT' }, name);
        }
      }

      await chmod(directory, 0o755);
      await cli(...args);
      for (const name of requested) await assertProjected(name);
    });
}

for (const blocked of ['cache', 'destination']) {
  test(`automatic Claude adoption keeps instructions active when the Cursor ${blocked} is unwritable`,
    permissionsRequired, async (t) => {
      const { root, home, vaultPath, env, cli, protect } = await fixture(t);
      const source = path.join(home, '.codex/AGENTS.md');
      const cursor = path.join(home, '.cursor/rules/skillsync.mdc');
      const claude = path.join(home, '.claude/CLAUDE.md');
      const previous = '# Original shared instructions\n';
      const content = '# Updated complete instructions\n';
      await write(source, previous);
      await cli('import', '--name', 'shared', '--from', source, '--to', `${source},${cursor}`);
      const profile = globalInstructionsVaultPath(vaultPath, 'shared');
      await writeFile(profile, content);
      await write(claude, content);
      const executable = path.join(root, 'bin/claude');
      await write(executable, '#!/bin/sh\nexit 0\n');
      await chmod(executable, 0o755);
      env.PATH = `${path.dirname(executable)}:/usr/bin:/bin`;
      const directory = blocked === 'cache' ? path.join(vaultPath, 'globals/cursor') : path.dirname(cursor);
      if (blocked === 'destination') await unlink(cursor);
      await protect(directory);

      await assert.rejects(cli('status'), (error) => error.code === 1
        && /EACCES/.test(error.stderr) && error.stderr.includes(directory));

      assert.equal((await lstat(claude)).isSymbolicLink(), true);
      assert.equal(await realpath(claude), await realpath(profile));
      assert.equal(await readFile(claude, 'utf8'), content);
      const saved = (await readdir(path.dirname(claude))).filter((name) => name.includes('.skillsync-backup-'));
      assert.equal(saved.length, 1);
      assert.equal(await readFile(path.join(path.dirname(claude), saved[0]), 'utf8'), content);
      if (blocked === 'cache') assert.equal(await readFile(cursor, 'utf8'), cursorHeader + previous);
      else await assert.rejects(lstat(cursor), { code: 'ENOENT' });

      await chmod(directory, 0o755);
      await cli('status');
      assert.equal((await lstat(claude)).isSymbolicLink(), true);
      assert.equal(await readFile(claude, 'utf8'), content);
      assert.equal(await readFile(cursor, 'utf8'), cursorHeader + content);
    });
}
