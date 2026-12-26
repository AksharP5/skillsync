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
import { exists } from '../src/core/fs.js';
import { ensureVault } from '../src/core/registry.js';

async function menuFixture(t) {
  const root = await tempDir(t, 'skillsync-menu-vault-');
  const home = path.join(root, 'home');
  const vaults = ['shown', 'connected-later'].map((name) => path.join(root, name));
  for (const vaultPath of vaults) {
    await initGitVault(vaultPath, `${vaultPath}.git`);
    await ensureVault(vaultPath);
    await addTarget({ vaultPath, deviceId: 'local', name: 'codex', targetPath: `${vaultPath}-skills`, autoImport: false });
    await publishGitVault(vaultPath, `${vaultPath}.git`, 'seed');
  }
  const [shown, connectedLater] = vaults;
  await writeCliConfig(home, shown, 'local');
  // Another terminal runs `skillsync connect` while a prompt is open.
  const connect = `await writeFile(${JSON.stringify(path.join(home, '.config', 'skillsync', 'config.json'))},
    ${JSON.stringify(JSON.stringify({ version: 1, repoPath: connectedLater, deviceId: 'local' }))});`;
  return { root, home, shown, connectedLater, connect };
}

test('removing a target from an open menu changes the vault on screen, not one connected since', async (t) => {
  const { root, home, shown, connectedLater, connect } = await menuFixture(t);
  const preload = await writePromptPreload(root, `
import { writeFile } from 'node:fs/promises';
const answers = ['targets', 'target:codex', 'remove', 'quit'];
export async function select() { return answers.shift(); }
export async function confirm() {
  ${connect}
  return true;
}
`);
  const { stdout } = await runCli(home, [], { nodeArgs: ['--import', preload] });
  assert.match(stdout, /Removed target codex/);
  const targets = async (vaultPath) => Object.keys((await loadLocalDevice(vaultPath, 'local')).targets);
  assert.deepEqual(await targets(shown), []);
  assert.deepEqual(await targets(connectedLater), ['codex']);
});

test('adding a skill from an open menu uses the vault on screen, not one connected since', async (t) => {
  const { root, home, shown, connectedLater, connect } = await menuFixture(t);
  const skill = await makeSkill(root, 'demo', '# Demo\n');
  const preload = await writePromptPreload(root, `
import { writeFile } from 'node:fs/promises';
const answers = ['add', 'quit'];
export async function select() { return answers.shift(); }
export async function checkbox() { return []; }
export async function confirm() { return false; }
export async function input() {
  ${connect}
  return ${JSON.stringify(skill)};
}
`);
  const { stdout } = await runCli(home, [], { nodeArgs: ['--import', preload] });
  assert.match(stdout, /demo: added/);
  assert.equal(await exists(path.join(shown, 'skills', 'demo')), true);
  assert.equal(await exists(path.join(connectedLater, 'skills', 'demo')), false);
});

test('uninstall keeps a folder that SkillSync started managing while the prompt was open', async (t) => {
  const { root, home, shown } = await menuFixture(t);
  const folder = await makeSkill(`${shown}-skills`, 'demo', '# Demo\n');
  await runCli(home, ['sync']);
  const preload = await writePromptPreload(root, `
import { writeFile } from 'node:fs/promises';
const answers = ['installed', 'uninstall', 'quit'];
export async function select() { return answers.shift(); }
export async function checkbox() { return ['demo']; }
export async function confirm() {
  await writeFile(${JSON.stringify(path.join(folder, '.skillsync-owned.json'))},
    ${JSON.stringify(JSON.stringify({ version: 1, skill: 'demo', vault: shown, source_hash: 'sha256-exec-v2:edited-since' }))});
  return true;
}
`);
  const { stdout } = await runCli(home, [], { nodeArgs: ['--import', preload] }).catch((error) => error);
  assert.match(stdout, /Skipped .*demo: SkillSync manages it now/);
  assert.equal(await exists(path.join(folder, 'SKILL.md')), true);
});
