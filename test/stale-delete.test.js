import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { writeCliConfig } from '../test-support/cli.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { loadDevice } from '../src/core/device.js';
import { git } from '../src/core/git.js';

const execFileAsync = promisify(execFile);
const cliPath = path.resolve('src/cli.js');

async function fixture(t) {
  const root = await tempDir(t, 'skillsync-stale-delete-');
  const remote = path.join(root, 'remote.git');
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  async function clone(vaultPath) {
    await git(['clone', '--no-local', remote, vaultPath]);
  }
  await git(['init', '--bare', '-b', 'main', remote]);
  await clone(a);
  await makeSkill(path.join(a, 'skills'), 'demo', '# Demo\n');
  await git(['add', '-A'], a);
  await git(['commit', '-m', 'seed skill'], a);
  await git(['push', '-u', 'origin', 'main'], a);
  for (const [deviceId, repoPath] of [['a', a], ['b', b]]) {
    await writeCliConfig(path.join(root, `home-${deviceId}`), repoPath, deviceId);
  }
  const cli = (deviceId, args, preload) => execFileAsync(process.execPath, [
    ...(preload ? ['--import', preload] : []), cliPath, ...args,
  ], {
    cwd: root,
    env: {
      ...process.env,
      HOME: path.join(root, `home-${deviceId}`),
      XDG_CONFIG_HOME: path.join(root, `home-${deviceId}`, '.config'),
    },
    timeout: 15000,
  });
  return { root, a, b, clone, cli };
}

async function confirmation(root, answer) {
  return writePromptPreload(root, `import assert from 'node:assert/strict';
export async function input({message}) {
  assert.equal(message, 'Delete demo from the vault and all devices? Type the skill name to confirm:');
  return ${JSON.stringify(answer)};
}
export function select() { throw Error('Unexpected select'); }
export function confirm() { throw Error('Unexpected confirm'); }
export function checkbox() { throw Error('Unexpected checkbox'); }
`);
}

for (const interactive of [false, true]) {
  test(`${interactive ? 'confirmed' : '--yes'} delete clears assignments pushed after the deleting clone last synced`, async (t) => {
    const { root, a, b, clone, cli } = await fixture(t);
    await cli('a', ['sync']);
    await clone(b);
    const target = path.join(root, 'b-codex');
    await cli('b', ['target', 'add', 'codex', target, '--no-auto-adopt']);
    await cli('b', ['install', 'demo', '--target', 'codex']);
    await assert.rejects(lstat(path.join(a, 'devices', 'b.json')), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(target, 'demo', 'SKILL.md'), 'utf8'), '# Demo\n');
    const preload = interactive ? await confirmation(root, 'demo') : undefined;

    const { stdout } = await cli('a', ['delete', 'demo', ...(interactive ? [] : ['--yes'])], preload);

    assert.match(stdout, /Deleted demo from the vault\./);
    await assert.rejects(lstat(path.join(a, 'skills', 'demo')), { code: 'ENOENT' });
    assert.deepEqual((await loadDevice(a, 'b')).installed, {});
    await cli('b', ['sync']);
    await assert.rejects(lstat(path.join(target, 'demo')), { code: 'ENOENT' });
    assert.deepEqual((await loadDevice(b, 'b')).installed, {});

    const source = await makeSkill(root, 'source', '# Demo\n');
    await cli('a', ['add', source, '--name', 'demo', '--yes']);
    await cli('b', ['sync']);

    assert.equal(await readFile(path.join(b, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Demo\n');
    await assert.rejects(lstat(path.join(target, 'demo')), { code: 'ENOENT' });
    assert.deepEqual((await loadDevice(b, 'b')).installed, {});
  });
}

test('installing a skill another device just deleted fails and leaves no assignment', async (t) => {
  const { root, a, b, clone, cli } = await fixture(t);
  await cli('a', ['sync']);
  await clone(b);
  const target = path.join(root, 'b-codex');
  await cli('b', ['target', 'add', 'codex', target, '--no-auto-adopt']);
  await cli('b', ['sync']);
  await cli('a', ['delete', 'demo', '--yes']);

  await assert.rejects(cli('b', ['install', 'demo', '--target', 'codex']), (error) => {
    assert.match(error.stderr, /demo was not installed\. Another device deleted it from the vault\./);
    assert.doesNotMatch(error.stdout, /Installed/);
    return true;
  });
  await cli('a', ['sync']);
  for (const vaultPath of [a, b]) assert.deepEqual((await loadDevice(vaultPath, 'b')).installed, {});
});

test('delete stops before changing the skill or initializing metadata when pull fails', async (t) => {
  const { root, a, cli } = await fixture(t);
  await git(['remote', 'set-url', 'origin', path.join(root, 'missing.git')], a);

  await assert.rejects(cli('a', ['delete', 'demo', '-y']), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /git pull --rebase --autostash failed/);
    assert.doesNotMatch(error.stdout, /Deleted demo/);
    return true;
  });

  assert.equal(await readFile(path.join(a, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Demo\n');
  assert.equal((await git(['status', '--porcelain'], a)).stdout, '');
  for (const name of ['registry.json', 'vault.json', 'devices', 'state', '.git/skillsync/local']) {
    await assert.rejects(lstat(path.join(a, name)), { code: 'ENOENT' });
  }
});

for (const interactive of [false, true]) {
  test(`${interactive ? 'cancelled' : 'unconfirmed non-interactive'} delete leaves the checkout untouched`, async (t) => {
    const { root, a, cli } = await fixture(t);
    await git(['remote', 'set-url', 'origin', path.join(root, 'missing.git')], a);
    if (interactive) {
      const { stdout } = await cli('a', ['delete', 'demo'], await confirmation(root, 'wrong-name'));
      assert.match(stdout, /Cancelled\./);
    } else {
      await assert.rejects(cli('a', ['delete', 'demo']), (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /Refusing to delete without --yes in non-interactive mode/);
        return true;
      });
    }
    assert.equal(await readFile(path.join(a, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Demo\n');
    assert.equal((await git(['status', '--porcelain'], a)).stdout, '');
  });
}
