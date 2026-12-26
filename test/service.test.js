import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { tempDir } from '../test-support/temp-dir.js';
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

test('LaunchAgent plist decoding preserves the label, arguments and PATH', (t) => {
  const [parser, ...args] = process.platform === 'darwin'
    ? ['/usr/bin/plutil', '-convert', 'json', '-o', '-', '--', '-']
    : ['python3', '-c', 'import json, plistlib, sys; json.dump(plistlib.loads(sys.stdin.buffer.read()), sys.stdout)'];
  for (const value of ['plain', '&<>"\'', '&#13;', '\r', '\r\n', '\t', '\n', '\u{1D11E}']) {
    const directory = `/opt/tool${value}dir`;
    const command = `${directory}/skillsync`;
    const label = `dev.${value}.daemon`;
    const pathValue = `/local/${value}bin`;
    const input = renderLaunchAgent({ label, command, args: [value, 'daemon'], pathValue, logPath: `${directory}/skillsync.log` });
    const result = spawnSync(parser, args, { input, encoding: 'utf8' });
    if (result.error?.code === 'ENOENT' && process.platform !== 'darwin') return t.skip('No system plist parser');
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const plist = JSON.parse(result.stdout);
    assert.equal(plist.Label, label);
    assert.deepEqual(plist.ProgramArguments, [command, value, 'daemon']);
    assert.equal(plist.StandardOutPath, `${directory}/skillsync.log`);
    assert.equal(plist.StandardErrorPath, `${directory}/skillsync.log`);
    assert.equal(plist.EnvironmentVariables.PATH, [directory, pathValue, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter));
  }
});

test('LaunchAgent rendering rejects characters XML 1.0 cannot represent in any string field', () => {
  for (const value of ['\0', '\b', '\v', '\f', '\x1f', '\ud800', '\udfff', '\ufffe', '\uffff']) {
    for (const fields of [{ label: value }, { command: `/bin/${value}` }, { args: [value] }, { pathValue: `/opt/${value}` }, { logPath: `/logs/${value}` }]) {
      assert.throws(() => renderLaunchAgent({ label: 'dev.skillsync', command: '/bin/node', pathValue: '/bin', logPath: '/logs/skillsync.log', ...fields }),
        /cannot appear in a LaunchAgent property list/);
    }
  }
});

test('daemonInvocation selects the first executable file on PATH, including symlinks', async (t) => {
  const root = await tempDir(t, 'skillsync-service-path-');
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

test('both service formats launch the stable CLI and keep the order of PATH', () => {
  const directory = '/home/user/.local/bin';
  const command = directory + '/skillsync';
  for (const [pathValue, expected] of [
    ['/usr/bin:/bin', `${directory}:/usr/bin:/bin`],
    [`${directory}:/usr/bin:/bin`, `${directory}:/usr/bin:/bin`],
    [`/opt/node24/bin:${directory}:/bin:${directory}`, `/opt/node24/bin:${directory}:/bin:/usr/bin`],
  ]) {
    const invocation = { command, args: ['daemon'], pathValue };
    const plist = renderLaunchAgent({ label: 'dev.skillsync.daemon', logPath: '/logs/skillsync.log', ...invocation });
    const unit = renderSystemdUserService(invocation);
    const environment = `${expected}:/usr/sbin:/sbin`;
    assert.ok(plist.includes(`<string>${command}</string><string>daemon</string>`));
    assert.ok(plist.includes(`<key>PATH</key><string>${environment}</string>`));
    assert.ok(unit.includes(`Environment="PATH=${environment}"`));
    assert.ok(unit.includes(`ExecStart="${command}" "daemon"`));
    assert.doesNotMatch(unit, /content-addressed/);
  }
});

test('systemd preserves pairs of literal path fragments in executables, arguments and PATH', () => {
  // Unit files interpret percent specifiers everywhere but shell-style variables only in arguments.
  const fragments = [
    { raw: '=', unit: '=' },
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
    const program = /["\\]/.test(raw)
      ? `"/bin/sh" "-c" "exec \\"$$@\\"" "skillsync" "/opt/${argument}/skillsync"`
      : `"/opt/${literal}/skillsync"`;
    assert.ok(lines.includes(`ExecStart=${program} "${argument}" "/checkout/${argument}/cli.js" "daemon"`), raw);
    assert.ok(lines.includes(`Environment="PATH=/opt/${literal}:/tools/${literal}:/usr/bin:/bin:/usr/sbin:/sbin"`), raw);
  }
});
