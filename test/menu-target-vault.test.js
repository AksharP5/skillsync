import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, loadLocalDevice } from '../src/core/device.js';
import { exists } from '../src/core/fs.js';
import { gitPrivatePath } from '../src/core/git.js';
import { acquireDirectoryLease } from '../src/core/lease.js';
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

test('uninstall waits for an active projection before checking ownership and removing a folder', async (t) => {
  const { root, home, shown } = await menuFixture(t);
  const folder = await makeSkill(`${shown}-skills`, 'demo', '# Demo\n');
  await runCli(home, ['sync']);
  const preload = await writePromptPreload(root, `
const answers = ['installed', 'uninstall', 'quit'];
export async function select() { return answers.shift(); }
export async function checkbox() { return ['demo']; }
export async function confirm() { return true; }
`);
  const release = await acquireDirectoryLease(await gitPrivatePath(shown, 'transactions'));
  const menu = runCli(home, [], { nodeArgs: ['--import', preload], timeout: 15000 });
  try {
    await Promise.race([once(menu.child.stderr, 'data'), menu]);
    await writeFile(path.join(folder, '.skillsync-owned.json'), JSON.stringify({
      version: 1, skill: 'demo', vault: shown, source_hash: 'sha256-exec-v2:edited-since',
    }));
  } finally {
    await release();
  }
  await assert.rejects(menu, { code: 1, stdout: /Skipped .*demo: SkillSync manages it now/, stderr: /Managed copy has local changes/ });
  assert.equal(await exists(path.join(folder, 'SKILL.md')), true);
});

test('uninstall keeps edits when another add takes ownership under the folder name during confirmation', async (t) => {
  const { root, home, shown } = await menuFixture(t);
  const targetPath = path.join(root, 'copies');
  await addTarget({ vaultPath: shown, deviceId: 'local', name: 'work', targetPath, mode: 'copy', autoImport: false });
  const folder = await makeSkill(targetPath, 'abcd', '---\nname: doc\n---\n# Original\n');
  await runCli(home, ['sync']);
  const file = path.join(folder, 'SKILL.md');
  const edited = '---\nname: doc\n---\n# Local edit\n';
  const preload = await writePromptPreload(root, `
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
const answers = ['installed', 'uninstall', 'quit'];
export async function select() { return answers.shift(); }
export async function checkbox() { return ['doc']; }
export async function confirm() {
  execFileSync(process.execPath, [process.argv[1], 'add', ${JSON.stringify(folder)}, '--name', 'abcd', '--target', 'work']);
  await writeFile(${JSON.stringify(file)}, ${JSON.stringify(edited)});
  return true;
}
`);
  await assert.rejects(runCli(home, [], { nodeArgs: ['--import', preload] }), {
    code: 1,
    stdout: /Skipped .*abcd: SkillSync manages it now/,
    stderr: /Managed copy has local changes/,
  });
  assert.equal(await readFile(file, 'utf8'), edited);
  assert.deepEqual((await loadLocalDevice(shown, 'local')).installed, { abcd: ['work'] });
});
