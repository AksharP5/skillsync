import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { ensureVault } from '../src/core/registry.js';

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
