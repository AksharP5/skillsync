import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { commitAllIfChanged, git, run } from '../src/core/git.js';
import { tempDir } from '../test-support/temp-dir.js';

function stopAfter(t, pidPath) {
  t.after(async () => {
    try {
      process.kill(Number(await readFile(pidPath, 'utf8')), 'SIGKILL');
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
  });
}

test('a process left running by a Git hook does not block sync', { timeout: 20_000 }, async (t) => {
  const repo = await tempDir(t, 'skillsync-leftover-');
  const pidPath = path.join(repo, '.git', 'leftover.pid');
  stopAfter(t, pidPath);
  await git(['init', '-q'], repo);
  await writeFile(path.join(repo, '.git/hooks/post-commit'), `#!/bin/sh\nsleep 60 &\necho $! > '${pidPath}'\n`, { mode: 0o755 });
  await writeFile(path.join(repo, 'file'), 'content\n');

  assert.equal(await commitAllIfChanged(repo, 'add file'), true);

  const { stdout } = await git(['log', '--format=%s'], repo);
  assert.equal(stdout, 'add file\n');
});

test('output and exit status survive a process that holds the pipes', { timeout: 20_000 }, async (t) => {
  const pidPath = path.join(await tempDir(t, 'skillsync-leftover-'), 'leftover.pid');
  stopAfter(t, pidPath);
  const script = `
    const child = require('node:child_process').spawn('sleep', ['60'], { stdio: ['ignore', 'inherit', 'inherit'] });
    require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));
    child.unref();
    process.exitCode = 3;
    process.stdout.write('x'.repeat(1_000_000));
  `;
  const running = run(process.execPath, ['-e', script]);
  // Output still has to arrive when this process was too busy to read it in time.
  setTimeout(() => { for (const end = Date.now() + 1500; Date.now() < end;); }, 300);
  await assert.rejects(running, (error) => {
    assert.match(error.message, /failed \(3\)/);
    assert.equal(error.stdout.length, 1_000_000);
    return true;
  });
});
