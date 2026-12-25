import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git } from '../src/core/git.js';
import { ensureVault } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

for (const custom of [false, true]) {
  test(`sync gives up on a dead SSH connection${custom ? ' unless the user configured SSH' : ''}`, async (t) => {
    const root = await tempDir(t, 'skillsync-stalled-');
    const [vaultPath, bin, log] = ['vault', 'bin', 'ssh.log'].map((name) => path.join(root, name));
    await initGitVault(vaultPath, path.join(root, 'remote.git'));
    await ensureVault(vaultPath);
    await publishGitVault(vaultPath, path.join(root, 'remote.git'), 'seed');
    await git(['remote', 'set-url', 'origin', 'git@example.invalid:owner/skills.git'], vaultPath);
    await mkdir(bin);
    const ssh = path.join(bin, 'ssh');
    await writeFile(ssh, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 255\n`);
    await chmod(ssh, 0o755);
    if (custom) await git(['config', 'core.sshCommand', `${ssh} -o ConnectTimeout=7`], vaultPath);
    const previous = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previous}`;
    t.after(() => { process.env.PATH = previous; });

    await assert.rejects(syncVault({ vaultPath }), /git pull --rebase --autostash failed/);
    const used = await readFile(log, 'utf8');
    if (custom) {
      assert.match(used, /ConnectTimeout=7 /);
      assert.doesNotMatch(used, /ServerAliveInterval/);
    } else {
      assert.match(used, /-o ConnectTimeout=60 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 /);
    }
  });
}
