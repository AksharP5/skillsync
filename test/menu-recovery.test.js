import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, loadLocalDevice } from '../src/core/device.js';
import { git } from '../src/core/git.js';
import { ensureVault, loadRegistry, rebuildRegistry } from '../src/core/registry.js';

test('the menu picks up changes before browsing and leaves the registry alone on quit', async (t) => {
  const root = await tempDir(t, 'skillsync-menu-');
  const vault = path.join(root, 'vault');
  await initGitVault(vault, path.join(root, 'remote.git'));
  await ensureVault(vault);
  await writeCliConfig(root, vault, 'local');
  const skill = await makeSkill(path.join(vault, 'skills'), 'before');
  const preload = await writePromptPreload(root, `
import { rename } from 'node:fs/promises';
const before = ${JSON.stringify(skill)};
const after = ${JSON.stringify(path.join(vault, 'skills', 'after'))};
let first = true;
export async function select() {
  if (!first) return 'quit';
  first = false;
  await rename(before, after);
  return 'skills';
}
export async function checkbox({ choices }) {
  console.log('choices: ' + choices.map((choice) => choice.value));
  await rename(after, before);
  return null;
}
`);
  const { stdout } = await runCli(root, [], { nodeArgs: ['--import', preload] });
  assert.match(stdout, /choices: after\n/);
  assert.deepEqual(Object.keys((await loadRegistry(vault)).skills), ['after']);
});

test('backing out of Targets, Settings, Add and Import leaves the registry alone', async (t) => {
  const home = await tempDir(t, 'skillsync-menu-');
  const vault = path.join(home, 'vault');
  await initGitVault(vault, path.join(home, 'remote.git'));
  await ensureVault(vault);
  await writeCliConfig(home, vault, 'local');
  await makeSkill(path.join(vault, 'skills'), 'unindexed');
  const preload = await writePromptPreload(home, `
const answers = ['targets', 'back', 'settings', 'back', 'add', null, 'import-local', null, 'quit'];
export async function select() { return answers.shift(); }
export const input = select;
`);
  await runCli(home, [], { nodeArgs: ['--import', preload] });
  assert.deepEqual((await loadRegistry(vault)).skills, {});
});

test('Esc cancels the skill or target being added instead of answering No', async (t) => {
  const home = await tempDir(t, 'skillsync-cancel-');
  const vault = path.join(home, 'vault');
  await initGitVault(vault, path.join(home, 'remote.git'));
  await ensureVault(vault);
  await writeCliConfig(home, vault, 'local');
  await addTarget({ vaultPath: vault, deviceId: 'local', name: 'codex', targetPath: path.join(home, 'codex') });
  const source = await makeSkill(home, 'draft');
  const preload = await writePromptPreload(home, `
const choices = ['add', 'targets', 'add', 'quit'];
const inputs = ${JSON.stringify([source, 'claude', path.join(home, 'claude'), ''])};
export async function select() { return choices.shift(); }
export async function input() { return inputs.shift(); }
export async function confirm() {
  throw Object.assign(Error('cancelled'), { name: 'CancelPromptError' });
}
`);
  await runCli(home, [], { nodeArgs: ['--import', preload] });
  assert.deepEqual((await loadRegistry(vault)).skills, {});
  assert.deepEqual(Object.keys((await loadLocalDevice(vault, 'local')).targets), ['codex']);
});

test('the menu survives an empty vault, a cancelled answer and a wrong skill folder', async (t) => {
  const root = await tempDir(t, 'skillsync-menu-');
  const [home, vaultPath, remote] = ['home', 'vault', 'remote.git'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  await ensureVault(vaultPath);
  await publishGitVault(vaultPath, remote, 'seed');
  await writeCliConfig(home, vaultPath, 'local');
  const skill = await makeSkill(root, 'demo', '# Demo\n');
  const preload = await writePromptPreload(root, `
const answers = ['devices', 'local', 'destinations', 'devices', 'local', 'skills', 'add', 'add', 'quit'];
export async function select({ message, choices }) {
  // As in the real prompt, a list without choices cannot be shown.
  if (!choices.length) throw Error('No selectable choices');
  return answers.shift();
}
export const checkbox = select;
let asked = 0;
export async function input({ validate }) {
  if (!asked++) throw Object.assign(Error('cancelled'), { name: 'CancelPromptError' });
  console.log('validation: ' + await validate('/wrong-folder'));
  if (await validate(${JSON.stringify(skill)}) !== true) throw Error('The real folder must pass');
  return ${JSON.stringify(skill)};
}
export async function confirm() { return false; }
`);
  const { stdout } = await runCli(home, [], { nodeArgs: ['--import', preload] });
  assert.equal(stdout.match(/No skills in vault yet/g).length, 2);
  assert.match(stdout, /validation: Skill check failed:\n- Skill path must be a regular directory: \/wrong-folder/);
  assert.match(stdout, /demo: added/i);
});

async function applyConflictingStash(t) {
  const home = await tempDir(t, 'skillsync-menu-sync-');
  const vault = path.join(home, 'vault');
  const remote = path.join(home, 'remote.git');
  await initGitVault(vault, remote);
  await ensureVault(vault);
  await publishGitVault(vault, remote, 'seed');
  await writeCliConfig(home, vault, 'local');

  await makeSkill(path.join(vault, 'skills'), 'stashed', '# Stashed\n');
  await rebuildRegistry(vault);
  await git(['add', '-A'], vault);
  await git(['stash', 'push'], vault);
  const stash = await git(['rev-parse', 'refs/stash'], vault);
  await makeSkill(path.join(vault, 'skills'), 'published', '# Published\n');
  await rebuildRegistry(vault);
  await git(['add', '-A'], vault);
  await git(['commit', '-m', 'publish another skill'], vault);
  await git(['push'], vault);
  await assert.rejects(git(['stash', 'apply'], vault));
  assert.equal((await git(['diff', '--name-only', '--diff-filter=U'], vault)).stdout, 'registry.json\n');
  return { home, vault, remote, stash };
}

for (const choice of ['sync', 'matrix', 'devices']) {
  test(`the ${choice} menu recovers a conflicted registry after applying a stash`, async (t) => {
    const { home, vault, remote, stash } = await applyConflictingStash(t);
    const preload = await writePromptPreload(home, `
const answers = [${JSON.stringify(choice)}, null];
export async function select() { return answers.shift(); }
`);
    const { stdout } = await runCli(home, [], { nodeArgs: ['--import', preload] });
    if (choice === 'sync') assert.match(stdout, /Synced and pushed changes/);
    assert.equal((await git(['status', '--porcelain'], vault)).stdout, '');
    assert.deepEqual(await git(['rev-parse', 'refs/stash'], vault), stash);
    const registry = JSON.parse((await git(['show', 'main:registry.json'], remote)).stdout);
    assert.deepEqual(Object.keys(registry.skills).sort(), ['published', 'stashed']);
    assert.equal((await git(['show', 'main:skills/stashed/SKILL.md'], remote)).stdout, '# Stashed\n');
    assert.equal((await git(['show', 'main:skills/published/SKILL.md'], remote)).stdout, '# Published\n');
  });
}
