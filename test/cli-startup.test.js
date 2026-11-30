import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { writePromptPreload } from '../test-support/prompt-preload.js';
import { git } from '../src/core/git.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function fixture(t, prompts, options) {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-startup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const preload = await writePromptPreload(root, prompts, options);
  const env = { ...process.env, HOME: root };
  return {
    root,
    run: (args) => execFileAsync(process.execPath, ['--import', preload, cli, ...args], { env, timeout: 10000 }),
  };
}

test('headless commands do not load interactive prompts', async (t) => {
  // Report the load even if the CLI catches the import error.
  const unexpectedLoad = 'Unexpected prompt dependency load';
  const { run } = await fixture(t, `import { writeSync } from 'node:fs';
const message = ${JSON.stringify(unexpectedLoad)};
writeSync(2, message + '\\n');
throw Error(message);
`, { setupStdin: '' });
  const help = await run(['help']);
  assert.match(help.stdout, /Usage:/);
  assert.ok(!help.stderr.includes(unexpectedLoad), help.stderr);
  await assert.rejects(() => run(['status']), (error) => {
    assert.match(error.stderr, /SkillSync is not set up/);
    assert.ok(!error.stderr.includes(unexpectedLoad), error.stderr);
    return true;
  });
});

test('lazy menu prompts retain Escape cancellation and remove their keypress listener', async (t) => {
  const { root, run } = await fixture(t, `export function select() {
  let reject;
  const promise = new Promise((_resolve, fail) => { reject = fail; });
  promise.cancel = () => {
    console.log('cancelled');
    reject(Object.assign(Error('cancelled'), { name: 'CancelPromptError' }));
  };
  setImmediate(() => process.stdin.emit('keypress', '', { name: 'escape' }));
  return promise;
}
export function confirm() { throw Error('Unexpected confirmation'); }
export function input() { throw Error('Unexpected input'); }
export function checkbox() { throw Error('Unexpected checkbox'); }
`, {
    setupStdin: `process.stdin.isTTY = true;
process.on('beforeExit', () => console.log('listeners=' + process.stdin.listenerCount('keypress')));
`,
  });
  const vaultPath = path.join(root, 'vault');
  await git(['init', '--quiet', vaultPath]);
  await mkdir(path.join(root, '.config', 'skillsync'), { recursive: true });
  await writeFile(path.join(root, '.config', 'skillsync', 'config.json'), JSON.stringify({
    version: 1, repoPath: vaultPath, deviceId: 'local',
  }));

  const { stdout } = await run([]);

  assert.match(stdout, /cancelled/);
  assert.match(stdout, /listeners=0/);
});
