import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, installSkill, loadDevice, scanTargets } from '../src/core/device.js';
import { git, gitPrivatePath } from '../src/core/git.js';
import { rebuildRegistry } from '../src/core/registry.js';

const group = ['share', 'set', '--target', 'claude,codex,antigravity'];

async function fixture(t, assignments = {}) {
  const home = await tempDir(t, 'skillsync-sharing-');
  const vaultPath = path.join(home, 'vault');
  const remote = path.join(home, 'remote.git');
  const deviceId = 'local';
  const options = { vaultPath, deviceId };
  const roots = {
    claude: path.join(home, '.claude', 'skills'),
    codex: path.join(home, '.codex', 'skills'),
    antigravity: path.join(home, '.gemini', 'config', 'skills'),
    agents: path.join(home, '.agents', 'skills'),
    other: path.join(home, 'other'),
  };
  await initGitVault(vaultPath, remote);
  await writeCliConfig(home, vaultPath, deviceId);
  await makeSkill(roots.claude, 'baseline');
  for (const [name, targetPath] of Object.entries(roots)) await addTarget({ ...options, name, targetPath });
  await scanTargets(options);
  for (const name of Object.keys(assignments)) await makeSkill(path.join(vaultPath, 'skills'), name);
  await rebuildRegistry(vaultPath);
  for (const [skillName, targets] of Object.entries(assignments)) await installSkill({ ...options, skillName, targets });
  await publishGitVault(vaultPath, remote, 'seed');
  const cli = (...args) => runCli(home, args);
  await cli('sync');
  return { ...roots, vaultPath, cli, device: () => loadDevice(vaultPath, deviceId) };
}

test('sharing previews a single additive batch and counts the agents folder once for Codex', async (t) => {
  const { vaultPath, claude, codex, antigravity, cli, device } = await fixture(t, {
    notes: ['claude', 'other', 'global'], common: ['agents'], manual: ['claude'],
    separate: ['other'], global: ['global'], blocked: ['codex'],
  });
  const blocked = path.join(claude, 'blocked');
  await symlink('../missing', blocked, 'dir');
  const local = await gitPrivatePath(vaultPath, 'local', 'devices', 'local.json');
  const before = await device();
  const snapshot = async () => [
    await readFile(local, 'utf8'), (await git(['rev-parse', 'HEAD'], vaultPath)).stdout,
    (await git(['status', '--porcelain'], vaultPath)).stdout,
  ];
  const saved = await snapshot();
  const command = [...group, '--include-existing', '--exclude', 'manual'];
  const preview = await cli(...command, '--dry-run');
  assert.match(preview.stdout, /notes -> antigravity, codex/);
  assert.match(preview.stdout, /common -> antigravity, claude\n/);
  assert.ok(preview.stderr.includes(blocked));
  assert.deepEqual(await snapshot(), saved);
  assert.match((await cli('share')).stdout, /off/);
  await assert.rejects(lstat(path.join(codex, 'notes')), { code: 'ENOENT' });

  const applied = await cli(...command);
  assert.ok(applied.stderr.includes(blocked));
  const after = await device();
  assert.equal(after.desired_generation, before.desired_generation + 1);
  assert.equal(after.applied_generation, after.desired_generation);
  assert.deepEqual(after.installed, {
    notes: ['antigravity', 'claude', 'codex', 'other'], common: ['agents', 'antigravity', 'claude'],
    manual: ['claude'], separate: ['other'], blocked: ['antigravity', 'codex'],
  });
  assert.deepEqual(after.global_installed, ['global', 'notes']);
  assert.equal(await readlink(blocked), '../missing');
  assert.ok((await lstat(path.join(codex, 'notes'))).isSymbolicLink());
  assert.ok((await lstat(path.join(antigravity, 'notes'))).isDirectory());
  await assert.rejects(lstat(path.join(codex, 'common')), { code: 'ENOENT' });
  for (const directory of ['devices', 'state']) {
    assert.doesNotMatch(await readFile(path.join(vaultPath, directory, 'local.json'), 'utf8'), /"sharing"|"exclude"/);
  }
});

test('only first auto-adoption shares a skill, and later syncs respect uninstalls and explicit installs', async (t) => {
  const { vaultPath, claude, codex, antigravity, agents, other, cli, device } = await fixture(t, {
    explicit: ['claude'], old: ['antigravity'],
  });
  await cli(...group, '--exclude', 'personal');
  await cli('target', 'auto-adopt', 'codex', 'off');
  await makeSkill(codex, 'disabled');
  await makeSkill(claude, 'personal');
  await makeSkill(claude, 'first', '# First\n');
  await makeSkill(antigravity, 'second');
  await makeSkill(agents, 'third');
  await makeSkill(other, 'unrelated');
  const bundle = path.join(claude, 'bundle');
  await mkdir(path.join(bundle, '.claude-plugin'), { recursive: true });
  await makeSkill(path.join(bundle, 'skills'), 'plugin-owned');
  const bucket = path.join(claude, 'synced', '054b761f-ba9d-409e-9242-6f11f84ba7ee_1bc4a4c2-3111-4572-a982-94898a28534e');
  await makeSkill(bucket, 'account-owned');
  await writeFile(path.join(bucket, 'manifest.json'), '{}');
  await cli('sync');
  assert.deepEqual((await device()).installed, {
    explicit: ['claude'], old: ['antigravity'], personal: ['claude'], unrelated: ['other'],
    first: ['antigravity', 'claude', 'codex'], second: ['antigravity', 'claude', 'codex'],
    third: ['agents', 'antigravity', 'claude'],
  });
  assert.equal(await readFile(path.join(antigravity, 'first', 'SKILL.md'), 'utf8'), '# First\n');
  assert.equal(await readFile(path.join(codex, 'first', 'SKILL.md'), 'utf8'), '# First\n');
  for (const name of ['baseline', 'disabled', 'plugin-owned', 'account-owned']) {
    await assert.rejects(lstat(path.join(vaultPath, 'skills', name)), { code: 'ENOENT' });
  }

  await cli('uninstall', 'first', '--target', 'codex');
  await cli('install', 'explicit', '--target', 'codex');
  await makeSkill(claude, 'old');
  await cli('sync');
  assert.deepEqual((await device()).installed.first, ['antigravity', 'claude']);
  assert.deepEqual((await device()).installed.explicit, ['claude', 'codex']);
  assert.deepEqual((await device()).installed.old, ['antigravity', 'claude']);
  await assert.rejects(lstat(path.join(codex, 'first')), { code: 'ENOENT' });
  assert.match((await cli('sync')).stdout, /No local changes to push/);
  await cli('share', 'off');
  await makeSkill(antigravity, 'later');
  await cli('sync');
  assert.deepEqual((await device()).installed.later, ['antigravity']);
  assert.ok((await lstat(path.join(antigravity, 'first'))).isDirectory());
});

test('adoption by one target keeps the sharing warning for another target at the same path', async (t) => {
  const { claude, codex, cli, device } = await fixture(t);
  await cli('target', 'add', 'alternate', codex, '--no-auto-adopt');
  await cli('share', 'set', '--target', 'claude,codex,alternate');
  await makeSkill(claude, 'notes');
  await makeSkill(codex, 'notes');

  for (const { stdout } of [await cli('sync', '--dry-run'), await cli('sync')]) {
    assert.match(stdout, /Skipped sharing with alternate because the path is occupied/);
    assert.doesNotMatch(stdout, /Skipped sharing with codex/);
  }
  assert.deepEqual((await device()).installed.notes, ['claude', 'codex']);
});

test('sharing skips occupied paths and follows target removal without re-enrolling a reused name', async (t) => {
  const { claude, codex, antigravity, cli, device } = await fixture(t);
  await makeSkill(codex, 'notes', '# Existing\n');
  await cli('sync');
  await cli(...group);
  await makeSkill(claude, 'baseline', '# Local edit\n');
  await makeSkill(antigravity, 'baseline', '# New skill\n');
  const { stdout } = await cli('sync');
  assert.match(stdout, /Skipped sharing with claude/);
  assert.equal(await readFile(path.join(claude, 'baseline', 'SKILL.md'), 'utf8'), '# Local edit\n');
  assert.deepEqual((await device()).installed.baseline, ['antigravity', 'codex']);
  assert.deepEqual((await device()).installed.notes, ['codex']);

  for (const target of ['codex,missing', 'claude,global', 'claude,claude', 'codex,agents,claude']) {
    await assert.rejects(cli('share', 'set', '--target', target), { code: 1 });
  }
  assert.match((await cli('share', 'show')).stdout, /antigravity, claude, codex/);
  await cli('target', 'remove', 'antigravity');
  assert.match((await cli('share')).stdout, /Skill sharing: claude, codex/);
  await cli('target', 'remove', 'codex');
  await cli('target', 'add', 'codex', codex);
  assert.match((await cli('share')).stdout, /off/);
});

test('comma lists never silently select different targets or exclude the wrong skills', async (t) => {
  const { vaultPath, cli, device } = await fixture(t, { 'a,b': ['claude'] });
  await addTarget({ vaultPath, deviceId: 'local', name: 'claude,codex', targetPath: path.join(vaultPath, '..', 'legacy') });
  await assert.rejects(cli('install', 'a,b', '--target', 'other, claude,codex'), /Ambiguous --target/);
  await assert.rejects(cli('install', 'a,b', '-t', 'other', '--target', 'claude,,codex'), /Ambiguous --target/);
  await assert.rejects(cli(...group, '--include-existing'), /Ambiguous --target/);
  const share = ['share', 'set', '-t', 'claude', '-t', 'codex', '--include-existing', '--exclude'];
  await assert.rejects(cli(...share, 'other, a, b'), /Ambiguous --exclude/);
  await cli(...share, 'a\\,b');
  assert.deepEqual((await device()).installed['a,b'], ['claude']);
  assert.match((await cli('share', 'show')).stdout, /Excluded skills: a,b$/m);
});

test('target lists respect escaped commas and repeated option boundaries', async (t) => {
  const { vaultPath, cli, device } = await fixture(t, { demo: ['claude'] });
  for (const name of ['claude,codex', 'codex,other', 'other,agents']) {
    await addTarget({ vaultPath, deviceId: 'local', name, targetPath: path.join(vaultPath, '..', name) });
  }
  await cli('install', 'demo', '--target', 'claude\\,codex,other', '-t', 'agents,antigravity');
  assert.deepEqual((await device()).installed.demo, ['agents', 'antigravity', 'claude', 'claude,codex', 'other']);
});
