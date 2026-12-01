import { mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { expandHome, pathInfo, readJson, writeJson } from './fs.js';
import { defaultDeviceId } from './device.js';

export function defaultConfigPath() {
  return path.join(homedir(), '.config', 'skillsync', 'config.json');
}

export function defaultRepoPath() {
  return path.join(homedir(), '.skillsync', 'repo');
}

async function configFileExists(configPath) {
  const filePath = path.resolve(configPath);
  let candidate = filePath;
  while (true) {
    const info = await pathInfo(candidate);
    if (info) {
      if (candidate === filePath) return true;
      // Missing descendants use defaults only when their existing ancestor resolves.
      await realpath(candidate);
      return false;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return false;
    candidate = parent;
  }
}

export async function loadConfig(configPath = defaultConfigPath()) {
  let config = {};
  try {
    if (await configFileExists(configPath)) config = await readJson(configPath);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('Config must be an object');
    }
    for (const field of ['repo', 'repoPath', 'deviceId']) {
      const value = config[field];
      if (value === undefined || (field === 'repo' && value === null)) continue;
      if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`${field} must be a non-empty string`);
      }
    }
  } catch (error) {
    throw new Error(`Cannot read SkillSync config at ${configPath}: ${error.message}`, { cause: error });
  }
  return {
    version: 1,
    repo: config.repo ?? null,
    repoPath: expandHome(config.repoPath ?? defaultRepoPath()),
    deviceId: config.deviceId ?? defaultDeviceId(),
  };
}

export async function saveConfig(config, configPath = defaultConfigPath()) {
  await mkdir(path.dirname(configPath), { recursive: true });
  // Resolve config links so writes update the underlying dotfiles entry.
  const destination = await configFileExists(configPath) ? await realpath(configPath) : configPath;
  const existing = await pathInfo(destination);
  const mode = existing?.isFile() ? existing.mode & 0o777 : undefined;
  await writeJson(destination, { version: 1, ...config }, { mode });
}

export async function isConfigured(configPath = defaultConfigPath()) {
  if (!await configFileExists(configPath)) return false;
  const config = await loadConfig(configPath);
  return Boolean(config.repoPath);
}
