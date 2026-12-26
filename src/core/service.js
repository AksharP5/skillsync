import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import path from 'node:path';

import { run } from './git.js';

const launchctlBootstrapAttempts = 20;
const launchctlBootstrapDelay = 250;

function splitPath(pathValue) {
  return String(pathValue || '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((entry) => path.resolve(entry));
}

export async function findExecutable(command, pathValue = process.env.PATH) {
  for (const directory of splitPath(pathValue)) {
    const candidate = path.join(directory, command);
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

export async function daemonInvocation({
  pathValue = process.env.PATH,
  execPath = process.execPath,
  cliPath = path.resolve(process.argv[1]),
} = {}) {
  const stableCli = await findExecutable('skillsync', pathValue);
  if (stableCli) {
    return { command: stableCli, args: ['daemon'] };
  }
  return { command: execPath, args: [cliPath, 'daemon'] };
}

export async function bootstrapLaunchAgent({
  domain,
  plistPath,
  runCommand = run,
  waitFor = wait,
}) {
  for (let attempt = 1; attempt <= launchctlBootstrapAttempts; attempt += 1) {
    try {
      return await runCommand('launchctl', ['bootstrap', domain, plistPath]);
    } catch (error) {
      const busy = /Bootstrap failed: 5: Input\/output error/.test(error?.message || String(error));
      if (!busy || attempt === launchctlBootstrapAttempts) throw error;
      await waitFor(launchctlBootstrapDelay);
    }
  }
}

function xmlEscape(value) {
  const text = String(value);
  const invalid = text.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u);
  if (invalid) {
    const code = invalid[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
    throw new Error(`Character U+${code} cannot appear in a LaunchAgent property list`);
  }
  return text
    .replaceAll('&', '&amp;')
    // XML normalizes literal carriage returns to newlines before parsing text.
    .replaceAll('\r', '&#13;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function servicePath(command, pathValue) {
  const directory = path.dirname(command);
  const entries = splitPath(pathValue);
  return [
    ...entries.includes(directory) ? [] : [directory],
    ...entries,
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter((entry, index, entries) => entries.indexOf(entry) === index).join(path.delimiter);
}

export function renderLaunchAgent({
  label,
  command,
  args = [],
  logPath,
  pathValue = process.env.PATH,
}) {
  const argumentsXml = [command, ...args]
    .map((argument) => `<string>${xmlEscape(argument)}</string>`)
    .join('');
  const environmentPath = servicePath(command, pathValue);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>${xmlEscape(label)}</string>\n  <key>ProgramArguments</key><array>${argumentsXml}</array>\n  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xmlEscape(environmentPath)}</string></dict>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>StandardOutPath</key><string>${xmlEscape(logPath)}</string>\n  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>\n</dict></plist>\n`;
}

function systemdQuote(value) {
  return `"${String(value)
    .replaceAll('%', '%%')
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
    .replaceAll('"', '\\"')}"`;
}

export function renderSystemdUserService({
  command,
  args = [],
  pathValue = process.env.PATH,
}) {
  // systemd refuses quotes, backslashes and control characters in the program's own path, but not in its arguments.
  // Keep the path in argv. Even with "--", env treats a path containing "=" as an assignment.
  const [program, ...programArgs] = /["'\\\x00-\x1f]/.test(command)
    ? ['/bin/sh', '-c', 'exec "$@"', 'skillsync', command, ...args]
    : [command, ...args];
  const invocation = [
    systemdQuote(program),
    ...programArgs.map((argument) => systemdQuote(argument).replaceAll('$', () => '$$')),
  ].join(' ');
  const environmentPath = servicePath(command, pathValue);
  return `[Unit]\nDescription=SkillSync daemon\n\n[Service]\nType=simple\nEnvironment=${systemdQuote(`PATH=${environmentPath}`)}\nExecStart=${invocation}\nRestart=always\nRestartSec=10\n\n[Install]\nWantedBy=default.target\n`;
}
