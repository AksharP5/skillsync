import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const execFileAsync = promisify(execFile);

export function cliEnv(home, overrides) {
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    ...overrides,
  };
}

export function runCli(home, args, { nodeArgs = [], env = cliEnv(home), ...options } = {}) {
  return execFileAsync(process.execPath, [...nodeArgs, cliPath, ...args], { ...options, env });
}

export async function writeCliConfig(home, repoPath, deviceId, indent) {
  const directory = path.join(home, '.config', 'skillsync');
  await mkdir(directory, { recursive: true });
  const config = { version: 1, repoPath, deviceId };
  await writeFile(path.join(directory, 'config.json'), JSON.stringify(config, null, indent));
}
