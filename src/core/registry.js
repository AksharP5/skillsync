import { constants } from 'node:fs';
import { access, chmod, cp, lstat, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { withDirectoryLease } from './lease.js';
import { checkSkillFolder } from './check.js';
import { normalizeGlobalInstalled, normalizeInstalled, readDeviceState, writeDeviceState } from './device-assignments.js';
import { git, gitPrivatePath, hashSyncedDirectory, ignoredGitPaths, withVaultReferences } from './git.js';
import {
  assertSafePathSegment,
  copyDir,
  ensureDir,
  exists,
  hashDirectory,
  pathInfo,
  readJson,
  readSkillName,
  removePath,
  writeJson,
} from './fs.js';

export const REGISTRY_FILE = 'registry.json';
export const VAULT_CONFIG_FILE = 'vault.json';

export function emptyRegistry() {
  return { version: 1, skills: {} };
}

export function defaultVaultConfig() {
  return {
    version: 1,
    policies: {
      delete_unassigned_skills: false,
    },
  };
}

export async function ensureVault(vaultPath) {
  await ensureDir(path.join(vaultPath, 'skills'));
  await ensureDir(path.join(vaultPath, 'devices'));
  await ensureDir(path.join(vaultPath, 'state'));
  for (const [file, value] of [[REGISTRY_FILE, emptyRegistry], [VAULT_CONFIG_FILE, defaultVaultConfig]]) {
    const destination = path.join(vaultPath, file);
    if (await exists(destination)) continue;
    try {
      await writeJson(destination, value(), { exclusive: true });
    } catch (error) {
      if (error.code === 'EEXIST') {
        // An existing dangling symlink does not point to published metadata.
        await stat(destination);
        continue;
      }
      if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes(error.code)) throw error;
      await initializeWithoutHardLinks(vaultPath, destination, value());
    }
  }
}

// A filesystem without hard links still publishes complete JSON via rename. Other
// first-time readers wait for the initializer before deciding whether to write.
async function initializeWithoutHardLinks(vaultPath, destination, value) {
  const directory = await gitPrivatePath(vaultPath, 'initialization') || vaultPath;
  const deadline = performance.now() + 10_000;
  while (!await exists(destination)) {
    try {
      return await withDirectoryLease(directory, { label: 'vault initialization', lockName: '.skillsync-initialize.lock' }, async () => {
        const entry = await pathInfo(destination);
        if (entry) await stat(destination);
        else await writeJson(destination, value);
      });
    } catch (error) {
      if (error.code !== 'SKILLSYNC_LEASE_BUSY' || performance.now() >= deadline) throw error;
      await delay(20);
    }
  }
}

export async function loadRegistry(vaultPath) {
  await ensureVault(vaultPath);
  const registry = await readJson(path.join(vaultPath, REGISTRY_FILE), emptyRegistry());
  return normalizeRegistry(registry);
}

function normalizeRegistry(registry) {
  return {
    version: 1,
    skills: registry?.skills && typeof registry.skills === 'object' ? registry.skills : {},
  };
}

export async function saveRegistry(vaultPath, registry) {
  await ensureVault(vaultPath);
  await writeJson(path.join(vaultPath, REGISTRY_FILE), normalizeRegistry(registry));
}

function normalizeVaultConfig(config) {
  return {
    version: 1,
    policies: {
      delete_unassigned_skills: config?.policies?.delete_unassigned_skills === true,
    },
  };
}

export async function loadVaultConfig(vaultPath) {
  await ensureVault(vaultPath);
  const config = await readJson(path.join(vaultPath, VAULT_CONFIG_FILE), defaultVaultConfig());
  return normalizeVaultConfig(config);
}

export async function saveVaultConfig(vaultPath, config) {
  return withVaultReferences(vaultPath, () => persistVaultConfig(vaultPath, config));
}

async function persistVaultConfig(vaultPath, config) {
  await ensureVault(vaultPath);
  const normalized = normalizeVaultConfig(config);
  await writeJson(path.join(vaultPath, VAULT_CONFIG_FILE), normalized);
  return normalized;
}

export async function setVaultPolicy({ vaultPath, name, enabled }) {
  if (name !== 'delete_unassigned_skills') {
    throw new Error(`Unknown vault policy: ${name}`);
  }
  return withVaultReferences(vaultPath, async () => {
    const config = await loadVaultConfig(vaultPath);
    config.policies[name] = Boolean(enabled);
    return persistVaultConfig(vaultPath, config);
  });
}

export async function validateSkillFolder(sourcePath) {
  await checkSkillFolder(sourcePath);
}

export async function compareSkillToVault({ vaultPath, sourcePath, name }) {
  await ensureVault(vaultPath);
  await validateSkillFolder(sourcePath);
  const skillName = assertSafePathSegment(
    name || await readSkillName(sourcePath),
    'Skill name',
  );
  const destination = path.join(vaultPath, 'skills', skillName);
  const sourceHash = await hashDirectory(sourcePath, { includeExecutableBits: true });
  if (!await exists(destination)) {
    return { name: skillName, path: destination, status: 'new', sourceHash };
  }
  await validateSkillFolder(destination);
  const vaultHash = await hashDirectory(destination, { includeExecutableBits: true });
  return {
    name: skillName,
    path: destination,
    status: sourceHash === vaultHash ? 'identical' : 'different',
    sourceHash,
    vaultHash,
  };
}

async function makeDirectoryWritable(directory) {
  try {
    await access(directory, constants.W_OK);
    return null;
  } catch (error) {
    if (error.code !== 'EACCES') throw error;
  }
  const mode = (await stat(directory)).mode & 0o7777;
  await chmod(directory, mode | 0o200);
  return mode;
}

async function removeDisposableDirectory(directory) {
  // Only disposable copies may have their read-only directories unlocked recursively.
  await makeDirectoryWritable(directory);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await removeDisposableDirectory(path.join(directory, entry.name));
  }
  await removePath(directory);
}

export async function addSkillToVault(options) {
  return withVaultReferences(options.vaultPath, () => importSkill(options));
}

async function importSkill({ vaultPath, sourcePath, name, overwrite = false }) {
  const comparison = await compareSkillToVault({ vaultPath, sourcePath, name });
  if (comparison.status === 'different' && !overwrite) {
    throw new Error(`Skill already exists in vault with different content: ${comparison.name}`);
  }
  if (comparison.status === 'identical') {
    await updateSkillEntry(vaultPath, comparison.name);
    return { name: comparison.name, path: comparison.path, status: 'identical' };
  }
  const importRoot = await gitPrivatePath(vaultPath, 'imports')
    || path.join(vaultPath, '.skillsync-local', 'imports');
  await ensureDir(importRoot);
  const skillRoot = path.dirname(comparison.path);
  const separateFilesystem = (await stat(importRoot)).dev !== (await stat(skillRoot)).dev;
  const staging = await mkdtemp(separateFilesystem
    ? path.join(skillRoot, '.skillsync-import-')
    : path.join(importRoot, 'skill-'));
  const replacement = path.join(staging, 'replacement');
  const original = path.join(staging, 'original');
  let backup = comparison.status === 'different' ? original : null;
  let backupDirectory = null;
  let preserved = false;
  let replaced = false;
  let originalMode = null;
  let replacementMode = null;
  try {
    if (separateFilesystem) await writeFile(path.join(staging, '.gitignore'), '*\n');
    await copyDir(sourcePath, replacement);
    await validateSkillFolder(replacement);
    // Moving a directory between parents requires write access to its root on POSIX.
    replacementMode = await makeDirectoryWritable(replacement);
    if (backup) {
      originalMode = await makeDirectoryWritable(comparison.path);
      await rename(comparison.path, original);
      preserved = true;
      if (originalMode !== null) await chmod(original, originalMode);
    }
    await rename(replacement, comparison.path);
    replaced = true;
    if (replacementMode !== null) await chmod(comparison.path, replacementMode);
    if (backup && separateFilesystem) {
      backupDirectory = await mkdtemp(path.join(importRoot, 'skill-'));
      backup = path.join(backupDirectory, 'original');
      await cp(original, backup, { recursive: true, dereference: false, verbatimSymlinks: true });
    }
    const registry = await loadRegistry(vaultPath);
    registry.skills[comparison.name] = await registryEntryForSkill(vaultPath, comparison.name);
    await saveRegistry(vaultPath, registry);
  } catch (error) {
    try {
      if (replaced) {
        await makeDirectoryWritable(comparison.path);
        await rename(comparison.path, replacement);
        if (replacementMode !== null) await chmod(replacement, replacementMode);
      }
      if (preserved) {
        await makeDirectoryWritable(original);
        await rename(original, comparison.path);
      }
      if (originalMode !== null) await chmod(comparison.path, originalMode);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError],
        `Skill import failed: ${error.message}\nRollback failed: ${rollbackError.message}\nRecover skill files from ${staging}`);
    }
    try {
      await removeDisposableDirectory(staging);
      if (backupDirectory) await removeDisposableDirectory(backupDirectory);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError],
        `Skill import failed: ${error.message}\nThe previous skill is unchanged. Could not remove staging files at ${staging}: ${cleanupError.message}`);
    }
    throw error;
  }
  // Keep the original intact, including read-only directories, for local recovery.
  if (!backup || separateFilesystem) await removeDisposableDirectory(staging);
  return {
    name: comparison.name,
    path: comparison.path,
    status: comparison.status === 'different' ? 'overwritten' : 'added',
    ...(backup ? { backup } : {}),
  };
}

export async function ensureSkillInRegistry(vaultPath, skillName) {
  return withVaultReferences(vaultPath, () => updateSkillEntry(vaultPath, skillName));
}

async function updateSkillEntry(vaultPath, skillName) {
  assertSafePathSegment(skillName, 'Skill name');
  const registry = await loadRegistry(vaultPath);
  const previous = registry.skills[skillName];
  const previousAtPath = previous?.path === path.posix.join('skills', skillName) ? previous : undefined;
  const entry = await registryEntryForSkill(vaultPath, skillName, undefined, previousAtPath);
  if (previous?.path === entry.path && previous.hash === entry.hash && previous.updated_at) {
    return previous;
  }
  registry.skills[skillName] = entry;
  await saveRegistry(vaultPath, registry);
  return registry.skills[skillName];
}

export async function registryEntryForSkill(vaultPath, skillName, ignoredPaths, previous) {
  assertSafePathSegment(skillName, 'Skill name');
  const relativePath = path.posix.join('skills', skillName);
  await validateSkillFolder(path.join(vaultPath, relativePath));
  // Retain matching legacy hashes so older devices don't rewrite unchanged registry entries.
  if (previous?.path === relativePath && previous.updated_at && typeof previous.hash === 'string'
    && previous.hash.startsWith('sha256:')) {
    const hash = await hashSyncedDirectory(vaultPath, relativePath, ignoredPaths, { legacy: true });
    if (hash === previous.hash) return { path: relativePath, hash, updated_at: previous.updated_at };
  }
  const hash = await hashSyncedDirectory(vaultPath, relativePath, ignoredPaths);
  return {
    path: relativePath,
    hash,
    updated_at: previous?.hash === hash && previous.updated_at ? previous.updated_at : new Date().toISOString(),
  };
}

export async function buildRegistry(vaultPath, previousSkills = {}) {
  const skillsDir = path.join(vaultPath, 'skills');
  const entries = await readdir(skillsDir, { withFileTypes: true });
  const registry = emptyRegistry();
  const ignoredPaths = await ignoredGitPaths(vaultPath);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillName = assertSafePathSegment(entry.name, 'Skill name');
    if (!await exists(path.join(skillsDir, skillName, 'SKILL.md'))) continue;
    registry.skills[skillName] = await registryEntryForSkill(vaultPath, skillName, ignoredPaths, previousSkills[skillName]);
  }
  return registry;
}

export async function rebuildRegistry(vaultPath) {
  return withVaultReferences(vaultPath, () => updateRegistry(vaultPath, { repair: true }));
}

async function updateRegistry(vaultPath, { repair = false } = {}) {
  await ensureVault(vaultPath);
  const before = await readJson(path.join(vaultPath, REGISTRY_FILE), null).catch((error) => {
    // Rebuilding repairs invalid JSON, so its previous entries are optional.
    if (repair && error instanceof SyntaxError) return null;
    throw error;
  });
  const registry = await buildRegistry(vaultPath, before?.skills ?? {});
  if (repair || !isDeepStrictEqual(before, registry)) await saveRegistry(vaultPath, registry);
  return registry;
}

// Called by the conflict resolver while the rebase owns vault references.
// Rebuilds a registry that both sides of a rebase changed, keeping timestamps of unchanged skills.
export async function mergeRegistryConflict(vaultPath) {
  const sides = await Promise.all([2, 3].map((stage) => git(['show', `:${stage}:${REGISTRY_FILE}`], vaultPath)
    .then(({ stdout }) => JSON.parse(stdout).skills)
    .catch(() => ({}))));
  await saveRegistry(vaultPath, await buildRegistry(vaultPath, { ...sides[0], ...sides[1] }));
}

export async function refreshChangedRegistryEntries(vaultPath) {
  await ensureVault(vaultPath);
  const before = await readJson(path.join(vaultPath, REGISTRY_FILE), emptyRegistry());
  const after = await buildRegistry(vaultPath, before?.skills ?? {});
  // An unchanged refresh is read-only. Before publishing, rebuild from current files
  // under the same lease as add, delete and pull so a stale scan cannot replace them.
  if (isDeepStrictEqual(before, after)) return after;
  return withVaultReferences(vaultPath, () => updateRegistry(vaultPath));
}

export async function deleteSkillFromVault({ vaultPath, skillName, eligible }) {
  assertSafePathSegment(skillName, 'Skill name');
  return withVaultReferences(vaultPath, async () => {
    if (eligible && !await eligible()) return false;
    return deleteSkill(vaultPath, skillName);
  });
}

// Returns whether anything was removed: the folder, the registry entry, or any assignment.
async function deleteSkill(vaultPath, skillName) {
  await ensureVault(vaultPath);
  const registry = await loadRegistry(vaultPath);
  const registered = Object.hasOwn(registry.skills, skillName);
  let unassigned = false;
  const skillsDir = path.join(vaultPath, 'skills');
  // Match the listing case-sensitively, so a case-insensitive filesystem cannot resolve `Demo`
  // to `demo`, but compare Unicode-normalized, since macOS may list `café` in decomposed form.
  const folders = await readdir(skillsDir).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const folder = folders.find((entry) => entry.normalize('NFC') === skillName.normalize('NFC'));
  const skillPath = path.join(skillsDir, folder ?? skillName);
  const skill = folder === undefined ? null : await lstat(skillPath);
  let staging = null;
  let backupDirectory = null;
  let original = null;
  let originalMode = null;
  let preserved = false;
  try {
    if (skill) {
      const backupRoot = await gitPrivatePath(vaultPath, 'deleted-skills')
        || path.join(vaultPath, '.skillsync-local', 'deleted-skills');
      await ensureDir(backupRoot);
      const skillRoot = path.dirname(skillPath);
      const separateFilesystem = (await stat(backupRoot)).dev !== (await stat(skillRoot)).dev;
      staging = await mkdtemp(separateFilesystem
        ? path.join(skillRoot, '.skillsync-delete-')
        : path.join(backupRoot, 'skill-'));
      original = path.join(staging, skillName);
      if (separateFilesystem) await writeFile(path.join(staging, '.gitignore'), '*\n');
      if (skill.isDirectory()) originalMode = await makeDirectoryWritable(skillPath);
      await rename(skillPath, original);
      preserved = true;
      if (originalMode !== null) await chmod(original, originalMode);
      if (separateFilesystem) {
        backupDirectory = await mkdtemp(path.join(backupRoot, 'skill-'));
        await cp(original, path.join(backupDirectory, skillName), {
          recursive: true, dereference: false, verbatimSymlinks: true,
        });
      }
    }
    const { updates, publishesInventory } = await skillAssignmentRemovals(vaultPath, skillName);
    unassigned = updates.length > 0;
    delete registry.skills[skillName];
    if (registered) {
      updates.push({ filePath: path.join(vaultPath, REGISTRY_FILE), value: registry, write: writeJson });
    }
    if (updates.length) await writeDeviceState(vaultPath, updates, { publishesInventory });
  } catch (error) {
    try {
      if (preserved) {
        if (skill.isDirectory()) await makeDirectoryWritable(original);
        await rename(original, skillPath);
      }
      if (originalMode !== null) await chmod(skillPath, originalMode);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError],
        `Skill deletion failed: ${error.message}\nRollback failed: ${rollbackError.message}\nRecover skill files from ${staging}`);
    }
    try {
      if (staging) await removeDisposableDirectory(staging);
      if (backupDirectory) await removeDisposableDirectory(backupDirectory);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError],
        `Skill deletion failed: ${error.message}\nThe skill was restored. Could not remove staging files: ${cleanupError.message}`);
    }
    throw error;
  }
  // The private original is retained. Only the extra same-filesystem staging copy is disposable.
  if (backupDirectory) await removeDisposableDirectory(staging);
  return Boolean(skill) || registered || unassigned;
}

async function skillAssignmentRemovals(vaultPath, skillName) {
  const devicesDir = path.join(vaultPath, 'devices');
  await mkdir(devicesDir, { recursive: true });
  const updates = [];
  let publishesInventory = false;
  for (const file of await readdir(devicesDir)) {
    if (!file.endsWith('.json')) continue;
    const filePath = path.join(devicesDir, file);
    const device = await readDeviceState(filePath);
    const installed = normalizeInstalled(device?.installed);
    const globalInstalled = normalizeGlobalInstalled(device);
    const changed = Object.hasOwn(installed, skillName) || globalInstalled.includes(skillName);
    if (!changed) continue;
    delete installed[skillName];
    const deviceId = assertSafePathSegment(file.slice(0, -'.json'.length), 'Device ID');
    const statePath = path.join(vaultPath, 'state', file);
    if (!await exists(statePath) && device && [
      'display_name',
      'last_seen',
      'applied_generation',
      'targets',
      'detected',
      'instructions',
    ].some((key) => Object.hasOwn(device, key))) {
      const targets = Object.fromEntries(Object.entries(device.targets || {}).map(([name, target]) => [
        name,
        {
          path: target.path,
          mode: target.mode || 'symlink',
          ...(target.scan_path ? { scan_path: target.scan_path } : {}),
          auto_adopt: Boolean(target.auto_adopt ?? target.auto_import),
        },
      ]));
      publishesInventory = true;
      updates.push({
        filePath: statePath,
        write: writeJson,
        value: {
          version: 1,
          device_id: deviceId,
          display_name: device.display_name || deviceId,
          applied_generation: Number.isInteger(Number(device.applied_generation))
            ? Math.max(0, Number(device.applied_generation))
            : 0,
          targets,
          detected: device.detected && typeof device.detected === 'object' ? device.detected : {},
          instructions: device.instructions || {},
        },
      });
    }
    const desiredGeneration = Number(device.generation ?? device.desired_generation);
    updates.push({
      filePath,
      write: writeJson,
      value: {
        version: 1,
        device_id: deviceId,
        generation: Number.isInteger(desiredGeneration) && desiredGeneration >= 0
          ? desiredGeneration + 1
          : 1,
        installed,
        global_installed: globalInstalled.filter((name) => name !== skillName),
      },
    });
  }
  return { updates, publishesInventory };
}

export async function listSkillFolders(vaultPath) {
  await ensureVault(vaultPath);
  const skillsDir = path.join(vaultPath, 'skills');
  const entries = await readdir(skillsDir, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

export async function resetVault(vaultPath) {
  await rm(vaultPath, { recursive: true, force: true });
  await ensureVault(vaultPath);
}
