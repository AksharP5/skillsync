import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { scanTargets } from '../src/core/device.js';
import { git } from '../src/core/git.js';
import { syncVault } from '../src/core/sync.js';

async function setup(t) {
  const root = await tempDir(t, 'skillsync-power-cut-');
  const [vaultPath, remote, other] = ['vault', 'remote.git', 'other'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  const { options } = await seedAssignedTarget(root, { skills: { alpha: '# alpha\n' } });
  await syncVault({ ...options, pull: false, pushChanges: false });
  await publishGitVault(vaultPath, remote, 'seed');
  return { root, vaultPath, remote, other, options };
}

/** Maps each file flushed during `operation` to the commit the vault was on at that moment. */
async function flushedDuring(t, vaultPath, operation) {
  const probe = await open(path.join(vaultPath, 'registry.json'));
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const { sync } = prototype;
  const flushed = new Map();
  const mocked = t.mock.method(prototype, 'sync', async function recordFlush() {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: vaultPath, encoding: 'utf8' }).trim();
    flushed.set((await this.stat()).ino, head);
    return sync.call(this);
  });
  await operation();
  mocked.mock.restore();
  return async (file) => flushed.get((await stat(path.join(vaultPath, file))).ino);
}

const headOf = async (vaultPath) => (await git(['rev-parse', 'HEAD'], vaultPath)).stdout.trim();

// Otherwise a power cut leaves empty files that the next sync takes for local edits and shares.
test('pulled files are on disk before the vault moves to the new commit', async (t) => {
  const { vaultPath, remote, other, options } = await setup(t);
  await git(['clone', '--quiet', remote, other], path.dirname(other));
  await mkdir(path.join(other, 'skills/beta'), { recursive: true });
  await writeFile(path.join(other, 'skills/beta/SKILL.md'), '# beta\n');
  await appendFile(path.join(other, 'skills/alpha/SKILL.md'), 'more\n');
  await git(['add', '-A'], other);
  await git(['commit', '-m', 'remote'], other);
  await git(['push'], other);

  const before = await headOf(vaultPath);
  const commitWhenFlushed = await flushedDuring(t, vaultPath, () => syncVault(options));
  assert.notEqual(await headOf(vaultPath), before);
  for (const file of ['skills/alpha/SKILL.md', 'skills/beta/SKILL.md']) assert.equal(await commitWhenFlushed(file), before, file);
});

test('local edits are on disk before the vault commits them', async (t) => {
  const { vaultPath, options } = await setup(t);
  await appendFile(path.join(vaultPath, 'skills/alpha/SKILL.md'), 'more\n');

  const before = await headOf(vaultPath);
  const commitWhenFlushed = await flushedDuring(t, vaultPath, () => syncVault(options));
  assert.notEqual(await headOf(vaultPath), before);
  assert.equal(await commitWhenFlushed('skills/alpha/SKILL.md'), before);
});

test('Git flushes the objects, index and branch of a commit', async (t) => {
  const { root, vaultPath, options } = await setup(t);
  const trace = path.join(root, 'trace.json');
  await appendFile(path.join(vaultPath, 'skills/alpha/SKILL.md'), 'more\n');
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    await syncVault(options);
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
  }
  const events = (await readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const command = (name) => events.find(({ event, argv }) => event === 'start' && argv.includes(name)).sid;
  const flushes = (name) => events.find((entry) => (
    entry.event === 'counter' && entry.sid === command(name) && entry.name === 'hardware-flush'))?.count ?? 0;
  assert.ok(flushes('add') >= 2, 'the new file content and the index');
  assert.ok(flushes('commit') >= 4, 'the new folders, commit and branch');
});

test('a command after a power cut says how to repair an empty inventory note', async (t) => {
  const { vaultPath, options } = await setup(t);
  await writeFile(path.join(vaultPath, '.git/skillsync/references/inventory.json'), '');
  await assert.rejects(scanTargets(options), /retry sync/);
  await syncVault(options);
  await scanTargets(options);
});
