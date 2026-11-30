import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  bootstrapLaunchAgent,
  daemonInvocation,
  renderLaunchAgent,
  renderSystemdUserService,
} from '../src/core/service.js';

test('launchd retries only busy failures and stops after at most twenty attempts', async () => {
  for (let failures = 0; failures <= 20; failures++) {
    for (const reason of ['Input/output error', 'Permission denied']) {
      const error = new Error(`Bootstrap failed: 5: ${reason}`);
      let calls = 0;
      const waits = [];
      const result = bootstrapLaunchAgent({
        domain: 'gui/501', plistPath: '/agent.plist',
        runCommand: async (command, args) => {
          assert.deepEqual([command, ...args], ['launchctl', 'bootstrap', 'gui/501', '/agent.plist']);
          if (++calls <= failures) throw error;
          return 'loaded';
        },
        waitFor: async (duration) => waits.push(duration),
      });
      const attempts = reason === 'Input/output error' ? Math.min(failures + 1, 20) : 1;
      if (attempts > failures) assert.equal(await result, 'loaded');
      else await assert.rejects(result, (caught) => caught === error);
      assert.equal(calls, attempts);
      assert.deepEqual(waits, Array(attempts - 1).fill(250));
    }
  }
});

test('daemonInvocation selects the first executable file on PATH, including symlinks', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-service-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = path.join(root, 'installed', 'skillsync');
  const entries = ['missing', 'directory', 'plain', 'installed', 'linked'];
  for (const entry of entries) await mkdir(path.join(root, entry));
  await mkdir(path.join(root, 'directory', 'skillsync'));
  await writeFile(path.join(root, 'plain', 'skillsync'), '', { mode: 0o600 });
  await writeFile(executable, '#!/bin/sh\n', { mode: 0o755 });
  await symlink(executable, path.join(root, 'linked', 'skillsync'));
  for (const first of entries) for (const second of entries) {
    const names = [first, second];
    const runnable = names.find((name) => name === 'linked' || name === 'installed');
    const pathValue = names.map((name) => path.join(root, name)).join(path.delimiter);
    assert.deepEqual(
      await daemonInvocation({ pathValue, execPath: '/bin/node', cliPath: '/checkout/cli.js' }),
      runnable ? { command: path.join(root, runnable, 'skillsync'), args: ['daemon'] }
        : { command: '/bin/node', args: ['/checkout/cli.js', 'daemon'] },
      pathValue,
    );
  }
});

test('service definitions execute the stable CLI directly', () => {
  const invocation = {
    command: '/home/user/.local/bin/skillsync',
    args: ['daemon'],
  };
  const plist = renderLaunchAgent({
    label: 'dev.skillsync.daemon',
    pathValue: '/usr/bin:/bin',
    ...invocation,
  });
  const unit = renderSystemdUserService({
    pathValue: '/usr/bin:/bin',
    ...invocation,
  });

  assert.match(plist, /<string>\/home\/user\/\.local\/bin\/skillsync<\/string><string>daemon<\/string>/);
  assert.match(
    plist,
    /<key>PATH<\/key><string>\/home\/user\/\.local\/bin:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin<\/string>/,
  );
  assert.match(
    unit,
    /Environment="PATH=\/home\/user\/\.local\/bin:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin"/,
  );
  assert.match(unit, /ExecStart="\/home\/user\/\.local\/bin\/skillsync" "daemon"/);
  assert.doesNotMatch(unit, /content-addressed/);
});

test('systemd preserves pairs of literal path fragments in executables, arguments and PATH', () => {
  // Unit files interpret percent specifiers everywhere but shell-style variables only in arguments.
  const fragments = [
    { raw: '%h', unit: '%%h' },
    { raw: '%', unit: '%%' },
    { raw: '${USER}', unit: '${USER}', argument: '$${USER}' },
    { raw: '$', unit: '$', argument: '$$' },
    { raw: '"', unit: '\\"' },
    { raw: '\\', unit: '\\\\' },
    { raw: ' ', unit: ' ' },
  ];
  for (const left of fragments) for (const right of fragments) {
    const raw = left.raw + right.raw;
    const literal = left.unit + right.unit;
    const argument = (left.argument ?? left.unit) + (right.argument ?? right.unit);
    const lines = renderSystemdUserService({
      command: `/opt/${raw}/skillsync`,
      args: [raw, `/checkout/${raw}/cli.js`, 'daemon'],
      pathValue: `/tools/${raw}:/usr/bin:/bin`,
    }).split('\n');
    assert.ok(lines.includes(`ExecStart="/opt/${literal}/skillsync" "${argument}" "/checkout/${argument}/cli.js" "daemon"`), raw);
    assert.ok(lines.includes(`Environment="PATH=/opt/${literal}:/tools/${literal}:/usr/bin:/bin:/usr/sbin:/sbin"`), raw);
  }
});
