import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { cliEnv, cliPath, writeCliConfig } from '../test-support/cli.js';
import { initGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';

test('a daemon whose file operations stop completing ends, so the service can start it again', { timeout: 30_000 }, async (t) => {
  const root = await tempDir(t, 'skillsync-stuck-');
  const vaultPath = path.join(root, 'vault');
  await initGitVault(vaultPath, path.join(root, 'remote.git'));
  await writeCliConfig(root, vaultPath, 'laptop');
  const pipe = path.join(root, 'pipe');
  await promisify(execFile)('mkfifo', [pipe]);
  // Opening a pipe that has no writer blocks a file worker for good. An hour passes in 0.6 seconds.
  const preload = path.join(root, 'preload.mjs');
  await writeFile(preload, `import { open } from 'node:fs';
const { log } = console;
const { setInterval } = globalThis;
globalThis.setInterval = (callback, delay) => setInterval(callback, delay / 6000);
console.log = (message) => {
  log(message);
  if (message.startsWith('SkillSync daemon started')) for (let i = 0; i < 4; i += 1) open(${JSON.stringify(pipe)}, () => {});
};
`);
  const child = spawn(process.execPath, ['--import', preload, cliPath, 'daemon'], {
    env: { ...cliEnv(root), UV_THREADPOOL_SIZE: '4' }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });

  const [, signal] = await once(child, 'close');

  assert.equal(signal, 'SIGKILL');
  assert.match(stderr, /sync did not finish in 60 minutes; stopping so the service can start again/);
});
