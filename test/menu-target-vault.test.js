import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, loadLocalDevice } from '../src/core/device.js';
import { ensureVault } from '../src/core/registry.js';

test('removing a target from an open menu changes the vault on screen, not one connected since', async (t) => {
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
  const preload = await writePromptPreload(root, `
import { writeFile } from 'node:fs/promises';
const answers = ['targets', 'target:codex', 'remove', 'quit'];
export async function select() { return answers.shift(); }
export async function confirm() {
  await writeFile(${JSON.stringify(path.join(home, '.config', 'skillsync', 'config.json'))},
    ${JSON.stringify(JSON.stringify({ version: 1, repoPath: connectedLater, deviceId: 'local' }))});
  return true;
}
`);
  const { stdout } = await runCli(home, [], { nodeArgs: ['--import', preload] });
  assert.match(stdout, /Removed target codex/);
  const targets = async (vaultPath) => Object.keys((await loadLocalDevice(vaultPath, 'local')).targets);
  assert.deepEqual(await targets(shown), []);
  assert.deepEqual(await targets(connectedLater), ['codex']);
});
