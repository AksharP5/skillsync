import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { addTarget, loadLocalDevice, scanTargets } from '../src/core/device.js';
import { rebuildRegistry } from '../src/core/registry.js';

async function fixture(t, confirmed, toInstall = ['new-skill']) {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const vaultPath = path.join(root, 'vault');
  const remote = path.join(root, 'remote.git');
  const targetPath = path.join(root, 'target');
  const options = { vaultPath, deviceId: 'local' };
  await initGitVault(vaultPath, remote);
  for (const [directory, body] of [
    [path.join(vaultPath, 'skills', 'existing'), '# Existing vault skill\n'],
    ...toInstall.map((name) => [path.join(vaultPath, 'skills', name), '# New vault skill\n']),
    [path.join(targetPath, 'existing'), '# Standalone existing skill\n'],
  ]) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'SKILL.md'), body);
  }
  await rebuildRegistry(vaultPath);
  await addTarget({ ...options, name: 'codex', targetPath, autoImport: false });
  await scanTargets(options);
  await publishGitVault(vaultPath, remote, 'seed fixture');

  await writeCliConfig(home, vaultPath, 'local');
  await writeFile(path.join(root, 'prompts.mjs'), `import assert from 'node:assert/strict';
let menus = 0;
export async function select({message}) {
  if (message === 'SkillSync') return menus++ === 0 ? 'skills' : 'quit';
  throw Error('Unexpected select: ' + message);
}
export async function checkbox({message, choices}) {
  if (message.startsWith('Install skills on ')) {
    assert.deepEqual(choices.filter((choice) => choice.checked).map((choice) => choice.value), ['existing']);
    return ${JSON.stringify(toInstall)};
  }
  if (message === 'Install where?') return ['codex'];
  throw Error('Unexpected checkbox: ' + message);
}
export async function confirm({message, default: defaultValue}) {
  assert.equal(message, 'Remove selected local detected skill folders from this device?');
  assert.equal(defaultValue, false);
  return ${confirmed};
}
export async function input() { throw Error('Unexpected input'); }
`);
  await writeFile(path.join(root, 'loader.mjs'), `export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@inquirer/prompts') return {url: new URL('./prompts.mjs', import.meta.url).href, shortCircuit: true};
  return nextResolve(specifier, context);
}`);
  const preload = path.join(root, 'preload.mjs');
  await writeFile(preload, `import {register} from 'node:module';
register('./loader.mjs', import.meta.url); process.stdin.isTTY = true;`);
  const browse = () => runCli(home, [], { nodeArgs: ['--import', preload], timeout: 15000 });
  const sync = () => runCli(home, ['sync'], { timeout: 15000 });
  return { vaultPath, targetPath, browse, sync };
}

for (const toInstall of [['new-skill'], ['first', 'second', 'third']]) {
  test(`declining local removal preserves the original selection through sync (${toInstall.length} staged for install)`, async (t) => {
    const { vaultPath, targetPath, browse, sync } = await fixture(t, false, toInstall);
    const before = await loadLocalDevice(vaultPath, 'local');
    assert.deepEqual(before.installed, {});

    const { stdout } = await browse();
    assert.doesNotMatch(stdout, /Installed .+ to codex|Removed existing/);
    assert.equal((await loadLocalDevice(vaultPath, 'local')).desired_generation, before.desired_generation);

    for (const afterSync of [false, true]) {
      if (afterSync) await sync();
      assert.deepEqual((await loadLocalDevice(vaultPath, 'local')).installed, before.installed);
      assert.equal(await readFile(path.join(targetPath, 'existing', 'SKILL.md'), 'utf8'), '# Standalone existing skill\n');
      for (const name of toInstall) await assert.rejects(lstat(path.join(targetPath, name)), { code: 'ENOENT' });
    }
  });
}

test('confirming local removal applies both installs and removals from the browse selection', async (t) => {
  const { vaultPath, targetPath, browse } = await fixture(t, true);

  const { stdout } = await browse();

  assert.match(stdout, /Installed new-skill to codex\. Removed existing from this device\./);
  assert.deepEqual((await loadLocalDevice(vaultPath, 'local')).installed, { 'new-skill': ['codex'] });
  assert.equal(await readFile(path.join(targetPath, 'new-skill', 'SKILL.md'), 'utf8'), '# New vault skill\n');
  await assert.rejects(lstat(path.join(targetPath, 'existing')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(vaultPath, 'skills', 'existing', 'SKILL.md'), 'utf8'), '# Existing vault skill\n');
});
