import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, link, lstat, mkdir, readFile, readdir, readlink, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { cliEnv, runCli } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { permissionsRequired, tempDir } from '../test-support/temp-dir.js';
import { configureGlobalInstructions, loadLocalDevice } from '../src/core/device.js';

const execFileAsync = promisify(execFile);
const content = '# Shared instructions\n';

async function fixture(t, { installed = true, manual = false, claudeOnly = false, chained = null } = {}) {
  const home = await tempDir(t, 'skillsync-unlink-policy-');
  const vault = path.join(home, 'vault');
  const remote = path.join(home, 'remote.git');
  const codex = path.join(home, '.codex', 'AGENTS.md');
  const claude = path.join(home, '.claude', 'CLAUDE.md');
  await mkdir(path.dirname(codex), { recursive: true });
  await writeFile(codex, content);
  if (chained) {
    await mkdir(path.dirname(claude), { recursive: true });
    await symlink(chained === 'relative' ? path.relative(path.dirname(claude), codex) : codex, claude);
  }
  await initGitVault(vault, remote);
  await writeFile(path.join(vault, 'README.md'), '# Test vault\n');
  await publishGitVault(vault, remote, 'initial vault');
  const configHome = path.join(home, '.config');
  await mkdir(path.join(configHome, 'skillsync'), { recursive: true });
  await writeFile(path.join(configHome, 'skillsync', 'config.json'), JSON.stringify({
    version: 1, repoPath: vault, deviceId: 'workstation',
  }));

  const bin = path.join(home, 'bin');
  await mkdir(bin);
  const { stdout: gitExecutable } = await execFileAsync('sh', ['-c', 'command -v git']);
  await symlink(gitExecutable.trim(), path.join(bin, 'git'));
  await symlink('/bin/sh', path.join(bin, 'sh'));
  if (installed) await writeFile(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const preload = await writePromptPreload(home, `
export async function select({message, choices}) {
  if (!process.env.SKILLSYNC_CAPTURE_CHOICES) throw Error('Unexpected prompt: ' + message);
  if (message === 'SkillSync') return 'settings';
  if (message === 'Settings') return 'toggle-instructions';
  console.log(JSON.stringify({message, values: choices.map(choice => choice.value)}));
  if (message === 'Global AGENTS.md profiles' && choices.some(choice => choice.value === 'unlink')) return 'unlink';
  throw Error('SKILLSYNC_CAPTURED_CHOICES');
}
export async function input() { throw Error('Unexpected input'); }
export async function confirm() { throw Error('Unexpected confirmation'); }
export async function checkbox() { throw Error('Unexpected checkbox'); }
`, { setupStdin: 'if (process.env.SKILLSYNC_CAPTURE_CHOICES) process.stdin.isTTY = true;' });
  const cli = (args, options = {}) => runCli(home, args, {
    nodeArgs: ['--import', preload],
    cwd: options.cwd,
    env: cliEnv(home, { PATH: bin, ...options.env }),
    timeout: 15000,
  });
  await cli(['instructions', 'import', '--name', 'workstation', '--from', codex,
    ...(claudeOnly ? ['--to', claude] : manual ? ['--to', `${codex},${claude}`] : [])]);
  return { home, vault, codex, claude, cli };
}

for (const manual of [false, true]) {
  test(`installed Claude cannot be unlinked from an ${manual ? 'explicitly' : 'automatically'} linked profile`, async (t) => {
    const { vault, codex, claude, cli } = await fixture(t, { manual });
    const before = await loadLocalDevice(vault, 'workstation');
    assert.equal((before.instructions.agents.auto_paths || []).length, manual ? 0 : 1);
    const link = await readlink(claude);
    const inode = (await lstat(claude)).ino;
    const files = await readdir(path.dirname(claude));
    for (const target of [claude, '~/.claude/CLAUDE.md']) {
      await assert.rejects(() => cli(['instructions', 'unlink', target]), (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /Claude instructions are automatically managed while Claude Code is installed/);
        assert.match(error.stderr, /skillsync instructions disable/);
        assert.doesNotMatch(error.stdout, /standalone local copy remains|Preserved matching Claude/);
        return true;
      });
      assert.equal((await lstat(claude)).ino, inode);
      assert.equal(await readlink(claude), link);
      assert.deepEqual(await loadLocalDevice(vault, 'workstation'), before);
      assert.deepEqual(await readdir(path.dirname(claude)), files);
    }
    await cli(['sync']);
    assert.equal((await lstat(claude)).ino, inode);
    assert.deepEqual(await readdir(path.dirname(claude)), files);
    assert.equal(await readFile(codex, 'utf8'), content);

    await cli(['instructions', 'disable']);
    await cli(['sync']);
    for (const destination of [codex, claude]) {
      assert.equal((await lstat(destination)).isSymbolicLink(), false);
      assert.equal(await readFile(destination, 'utf8'), content);
    }
    await writeFile(claude, '# Independent Claude instructions\n');
    assert.equal(await readFile(codex, 'utf8'), content);
  });
}

test('manually linked Claude can be unlinked when Claude Code is absent', async (t) => {
  const { vault, codex, claude, cli } = await fixture(t, { installed: false, manual: true });
  const result = await cli(['instructions', 'unlink', claude]);
  assert.match(result.stdout, /standalone local copy remains/);
  await cli(['sync']);
  assert.equal((await lstat(claude)).isSymbolicLink(), false);
  assert.equal(await readFile(claude, 'utf8'), content);
  assert.deepEqual((await loadLocalDevice(vault, 'workstation')).instructions.agents.paths, [codex]);
  await writeFile(claude, '# Independent Claude instructions\n');
  assert.equal(await readFile(codex, 'utf8'), content);
});

test('relative links for other providers and custom paths can be unlinked from a different directory with Claude installed', async (t) => {
  const { home, codex, claude, cli } = await fixture(t);
  const original = path.join(home, 'project');
  const elsewhere = path.join(home, 'elsewhere', 'nested');
  await mkdir(original);
  await mkdir(elsewhere, { recursive: true });
  const paths = [codex, path.join(home, '.config', 'opencode', 'AGENTS.md'),
    path.join(home, '.cursor', 'rules', 'skillsync.mdc'), path.join(original, 'custom', 'AGENTS.md')];

  for (const destination of paths.slice(1)) {
    await cli(['instructions', 'link', path.relative(original, destination)], { cwd: original });
  }
  await cli(['sync'], { cwd: elsewhere });
  for (const destination of paths) {
    assert.equal((await lstat(destination)).isSymbolicLink(), true);
    const misplaced = path.resolve(elsewhere, path.relative(original, destination));
    await assert.rejects(lstat(misplaced), { code: 'ENOENT' });
    await cli(['instructions', 'unlink', path.relative(elsewhere, destination)], { cwd: elsewhere });
    await cli(['sync'], { cwd: original });
    assert.equal((await lstat(destination)).isSymbolicLink(), false);
    assert.equal(await readFile(destination, 'utf8'), destination.endsWith('.mdc')
      ? `---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n${content}` : content);
  }
  assert.equal((await lstat(claude)).isSymbolicLink(), true);
});

test('unlink resolves a unique directory alias and keeps separately configured aliases', async (t) => {
  const { home, vault, codex, claude, cli } = await fixture(t);
  const alias = async (target, name) => {
    const directory = path.join(home, name);
    await symlink(path.dirname(target), directory, 'dir');
    return path.join(directory, path.basename(target));
  };
  const otherCodex = await alias(codex, 'codex-alias');
  const unconfiguredAlias = await alias(codex, 'codex-lookup');
  const otherClaude = await alias(claude, 'claude-alias');
  const unrelated = path.join(home, 'project', 'AGENTS.md');
  await mkdir(path.dirname(unrelated));
  await symlink(await realpath(codex), unrelated);
  await assert.rejects(() => cli(['instructions', 'unlink', unrelated]), /path is not linked/);
  assert.equal((await lstat(unrelated)).isSymbolicLink(), true);

  await cli(['instructions', 'link', otherCodex]);
  await assert.rejects(() => cli(['instructions', 'unlink', unconfiguredAlias]), /Several configured global instructions paths/);
  await cli(['instructions', 'unlink', otherCodex]);
  assert.deepEqual((await loadLocalDevice(vault, 'workstation')).instructions.agents.paths, [codex, claude]);
  assert.equal((await lstat(codex)).isSymbolicLink(), true);
  const legacyPaths = [codex, '~/.codex/AGENTS.md', claude];
  await configureGlobalInstructions({
    vaultPath: vault, deviceId: 'workstation', targetPaths: legacyPaths, appliedProfile: 'workstation',
  });
  assert.deepEqual((await loadLocalDevice(vault, 'workstation')).instructions.agents.paths, legacyPaths);
  await cli(['instructions', 'unlink', unconfiguredAlias]);
  assert.deepEqual((await loadLocalDevice(vault, 'workstation')).instructions.agents.paths, [claude]);
  assert.equal((await lstat(codex)).isSymbolicLink(), false);
  assert.equal(await readFile(codex, 'utf8'), content);

  await assert.rejects(() => cli(['instructions', 'unlink', otherClaude]), /Claude instructions are automatically managed/);
  await cli(['instructions', 'link', otherClaude]);
  await assert.rejects(() => cli(['instructions', 'unlink', otherClaude]), /Claude instructions are automatically managed/);
  const customClaude = path.join(home, 'project', 'CLAUDE.md');
  await cli(['instructions', 'link', customClaude]);
  await cli(['instructions', 'unlink', customClaude]);
  assert.equal((await lstat(customClaude)).isFile(), true);
  assert.equal(await readFile(customClaude, 'utf8'), content);
  assert.equal((await lstat(claude)).isSymbolicLink(), true);
  assert.equal((await lstat(unrelated)).isSymbolicLink(), true);
});

test('a broken Claude directory does not block a custom unlink when Claude Code is absent', async (t) => {
  const { home, cli } = await fixture(t, { installed: false });
  const custom = path.join(home, 'project', 'CLAUDE.md');
  await cli(['instructions', 'link', custom]);
  await symlink('.claude', path.join(home, '.claude'), 'dir');

  await cli(['instructions', 'unlink', custom]);

  assert.equal((await lstat(custom)).isFile(), true);
  assert.equal(await readFile(custom, 'utf8'), content);
});

test('case-insensitive spellings preserve managed Claude and retained instructions', async (t) => {
  const { home, vault, claude, cli } = await fixture(t);
  const alternateClaude = path.join(path.dirname(claude), 'claude.md');
  try {
    await lstat(alternateClaude);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return t.skip('requires a case-insensitive filesystem');
  }
  await cli(['instructions', 'link', alternateClaude]);
  const before = (await loadLocalDevice(vault, 'workstation')).instructions.agents.paths;
  const claudeInode = (await lstat(claude)).ino;
  await assert.rejects(() => cli(['instructions', 'unlink', alternateClaude]), /Claude instructions are automatically managed/);
  assert.equal((await lstat(claude)).ino, claudeInode);
  assert.deepEqual((await loadLocalDevice(vault, 'workstation')).instructions.agents.paths, before);

  const upper = path.join(home, 'notes', 'NOTES.md');
  const lower = path.join(home, 'notes', 'notes.md');
  const unicode = path.join(home, 'notes', 'RÉSUMÉ.md');
  const alternateUnicode = path.join(home, 'notes', 'résumé.md');
  for (const [stored, alternate] of [[upper, lower], [unicode, alternateUnicode]]) {
    await cli(['instructions', 'link', stored]);
    const inode = (await lstat(stored)).ino;
    assert.equal((await lstat(alternate)).ino, inode);
    await cli(['instructions', 'link', alternate]);
    const retained = await cli(['instructions', 'unlink', alternate]);
    assert.match(retained.stdout, /Unlinked .* from this device's configuration\./);
    assert.doesNotMatch(retained.stdout, /standalone local copy remains/);
    assert.equal((await lstat(stored)).ino, inode);
    assert.equal(await readFile(stored, 'utf8'), content);
    assert.ok((await loadLocalDevice(vault, 'workstation')).instructions.agents.paths.includes(stored));
  }

  await unlink(upper);
  await assert.rejects(() => cli(['instructions', 'unlink', lower]), /path is not linked/);
  assert.ok((await loadLocalDevice(vault, 'workstation')).instructions.agents.paths.includes(upper));
  await cli(['sync', '--no-pull']);
  assert.equal((await lstat(upper)).isSymbolicLink(), true);

  const cursor = path.join(home, 'notes', 'skillsync.mdc');
  await cli(['instructions', 'link', cursor]);
  const detached = await cli(['instructions', 'unlink', path.join(path.dirname(cursor), 'SKILLSYNC.mdc')]);
  assert.match(detached.stdout, /standalone local copy remains/);
  assert.equal((await lstat(cursor)).isFile(), true);
  assert.equal(await readFile(cursor, 'utf8'), `---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n${content}`);
});

for (const [provider, alternateName, otherSpelling] of [
  ['codex', 'agents.md'],
  ['cursor', 'SKILLSYNC.mdc'],
  ['codex', 'Agents.md', 'agents.md'],
]) {
  test(`using a profile through ${alternateName}${otherSpelling ? ` with ${otherSpelling} also linked` : ''} keeps the existing ${provider} link`, async (t) => {
    const { home, vault, codex, cli } = await fixture(t);
    const linked = provider === 'codex' ? codex : path.join(home, '.cursor', 'rules', 'skillsync.mdc');
    if (provider === 'cursor') await cli(['instructions', 'link', linked]);
    assert.equal((await lstat(linked)).isSymbolicLink(), true);
    const alternate = path.join(path.dirname(linked), alternateName);
    try {
      await lstat(alternate);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return t.skip('requires a case-insensitive filesystem');
    }
    if (otherSpelling) await cli(['instructions', 'link', path.join(path.dirname(linked), otherSpelling)]);
    const header = provider === 'cursor' ? '---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n' : '';

    await cli(['instructions', 'use', 'workstation', '--path', alternate]);
    await cli(['sync']);

    assert.equal((await lstat(linked)).isSymbolicLink(), true);
    assert.equal(await readFile(linked, 'utf8'), header + content);
    const { paths } = (await loadLocalDevice(vault, 'workstation')).instructions.agents;
    assert.ok(paths.includes(linked));
    assert.ok(!paths.includes(alternate));
  });
}

test('differently cased hard link entries stay independent on a case-sensitive filesystem', async (t) => {
  const { home, vault, cli } = await fixture(t);
  const upper = path.join(home, 'notes', 'NOTES.md');
  const lower = path.join(home, 'notes', 'notes.md');
  await cli(['instructions', 'link', upper]);
  try {
    await link(upper, lower);
  } catch (error) {
    if (!['EEXIST', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'].includes(error.code)) throw error;
    return t.skip('requires distinct case-sensitive hard links');
  }
  const first = await lstat(upper);
  const second = await lstat(lower);
  if (!second.isSymbolicLink() || first.ino !== second.ino || first.dev !== second.dev) {
    return t.skip('requires a filesystem that hard links symlinks directly');
  }

  await assert.rejects(() => cli(['instructions', 'unlink', lower]), /path is not linked/);
  await cli(['instructions', 'link', lower]);
  await cli(['instructions', 'unlink', upper]);

  assert.equal((await lstat(upper)).isFile(), true);
  assert.equal(await readFile(upper, 'utf8'), content);
  const retained = await lstat(lower);
  assert.equal(retained.ino, second.ino);
  assert.equal(retained.isSymbolicLink(), true);
  assert.ok((await loadLocalDevice(vault, 'workstation')).instructions.agents.paths.includes(lower));
});

test('using one hard-linked spelling in an unlistable directory keeps the previous behavior', permissionsRequired, async (t) => {
  const { home, cli } = await fixture(t);
  const directory = path.join(home, 'notes');
  const upper = path.join(directory, 'NOTES.md');
  const lower = path.join(directory, 'notes.md');
  await cli(['instructions', 'link', upper]);
  try {
    await link(upper, lower);
  } catch (error) {
    if (!['EEXIST', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'].includes(error.code)) throw error;
    return t.skip('requires distinct case-sensitive hard links');
  }
  if (!(await lstat(lower)).isSymbolicLink()) return t.skip('requires a filesystem that hard links symlinks directly');
  await chmod(directory, 0o300);
  try {
    await cli(['instructions', 'use', 'workstation', '--path', lower]);
  } finally {
    await chmod(directory, 0o755);
  }

  assert.equal((await lstat(upper)).isFile(), true);
  assert.equal(await readFile(upper, 'utf8'), content);
  assert.equal((await lstat(lower)).isSymbolicLink(), true);
});

for (const claudeOnly of [false, true]) {
  test(`instruction settings offer only supported unlink choices with ${claudeOnly ? 'Claude alone' : 'Codex and Claude'}`, async (t) => {
    const { codex, claude, cli } = await fixture(t, { claudeOnly });
    if (claudeOnly) {
      await assert.rejects(() => cli(['instructions', 'unlink', claude]), (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /Claude instructions are automatically managed/);
        assert.match(error.stderr, /skillsync instructions disable/);
        return true;
      });
    }
    await assert.rejects(() => cli([], { env: { SKILLSYNC_CAPTURE_CHOICES: '1' } }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /SKILLSYNC_CAPTURED_CHOICES/);
      const captured = error.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
      const profiles = captured.find(({ message }) => message === 'Global AGENTS.md profiles');
      assert.ok(profiles.values.includes('disable'));
      assert.equal(profiles.values.includes('unlink'), !claudeOnly);
      if (!claudeOnly) {
        assert.deepEqual(captured.find(({ message }) => message === 'Global instructions path to unlink').values, [codex]);
      }
      return true;
    });
  });
}

for (const chained of ['relative', 'absolute']) {
  test(`Claude follows the profile after unlinking AGENTS.md through ${chained} links`, async (t) => {
    const { vault, codex, claude, cli } = await fixture(t, { chained });
    await cli(['sync']);
    const profile = await realpath(path.join(vault, 'globals', 'agents', 'workstation.md'));
    assert.equal(await realpath(path.resolve(path.dirname(claude), await readlink(claude))), profile);

    await cli(['instructions', 'unlink', codex]);
    await cli(['sync']);

    assert.equal((await lstat(codex)).isFile(), true);
    assert.equal(await readFile(codex, 'utf8'), content);
    assert.equal(await realpath(claude), profile);
  });
}

for (const manual of [false, true]) {
  test(`installed Claude follows a profile selected for other paths when ${manual ? 'explicitly' : 'automatically'} linked`, async (t) => {
    const { home, vault, codex, claude, cli } = await fixture(t, { manual });
    const other = path.join(home, 'other', 'AGENTS.md');
    await mkdir(path.dirname(other), { recursive: true });
    await writeFile(other, '# Other instructions\n');

    await cli(['instructions', 'import', '--name', 'other', '--from', other, '--to', codex]);
    const { stdout } = await cli(['sync']);

    const profile = await realpath(path.join(vault, 'globals', 'agents', 'other.md'));
    assert.equal(await realpath(codex), profile);
    assert.equal(await realpath(claude), profile);
    assert.doesNotMatch(stdout, /Claude instructions differ/);
  });
}
