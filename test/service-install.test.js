import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { tempDir } from '../test-support/temp-dir.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

for (const mode of ['absolute', 'unset', 'empty', 'relative']) {
  test(`service install uses the systemd directory for ${mode} XDG_CONFIG_HOME`, {
    skip: process.platform !== 'linux',
  }, async (t) => {
    const root = await tempDir(t, 'skillsync-service-install-');
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    const callsPath = path.join(root, 'systemctl-calls');
    await mkdir(home);
    await mkdir(bin);
    const systemctl = path.join(bin, 'systemctl');
    await writeFile(systemctl, '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$SKILLSYNC_TEST_SYSTEMCTL_LOG"\n');
    await chmod(systemctl, 0o755);

    const xdgConfigHome = {
      absolute: path.join(root, 'custom config'),
      empty: '',
      relative: 'relative-config',
    }[mode];
    const env = {
      ...process.env,
      HOME: home,
      PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}`,
      SKILLSYNC_TEST_SYSTEMCTL_LOG: callsPath,
    };
    delete env.XDG_CONFIG_HOME;
    if (xdgConfigHome !== undefined) env.XDG_CONFIG_HOME = xdgConfigHome;

    await execFileAsync(process.execPath, [cli, 'service', 'install'], { cwd: root, env });

    const configHome = mode === 'absolute' ? xdgConfigHome : path.join(home, '.config');
    const unit = await readFile(path.join(configHome, 'systemd', 'user', 'skillsync.service'), 'utf8');
    assert.match(unit, /ExecStart=.*"daemon"/);
    assert.deepEqual((await readFile(callsPath, 'utf8')).trim().split('\n'), [
      '--user daemon-reload',
      '--user enable skillsync.service',
      '--user restart skillsync.service',
    ]);
  });
}

test('service install on macOS keeps the daemon log in the user Library', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const home = await tempDir(t, 'skillsync-service-install-');
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'launchctl'), '#!/bin/sh\n', { mode: 0o755 });
  const { stdout } = await execFileAsync(process.execPath, [cli, 'service', 'install'], {
    cwd: home, env: { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}` },
  });
  const logPath = path.join(home, 'Library/Logs/skillsync.log');
  assert.ok(stdout.includes(`Log: ${logPath}`));
  await writeFile(logPath, '');
  const plist = await readFile(path.join(home, 'Library/LaunchAgents/dev.skillsync.daemon.plist'), 'utf8');
  assert.equal(plist.split(`<string>${logPath}</string>`).length, 3);
});
