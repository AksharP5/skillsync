import { constants, lstatSync, statSync } from 'node:fs';
import { access, chmod, cp, lstat, mkdtemp, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { withDirectoryLease } from './lease.js';
import { checkSkillFolder, inspectSkillFolder, inspectVault } from './check.js';
import {
  legacyReportedStateFromManifest, nextDesiredGeneration, normalizeDesiredState, readDeviceState, writeDeviceState,
} from './device-assignments.js';
import {
  MAX_PUSHED_BYTES, assertPushableFiles, foldedPath, git, gitPrivatePath, hashStoredSkills, hashSyncedDirectory, ignoredGitPaths,
  ignoredSkillPaths, isGitRepo, withVaultContentCache, withVaultReferences,
} from './git.js';
import { forgetContent } from './content-cache.js';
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
  writePrivateJson,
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
  for (const name of ['skills', 'devices', 'state']) {
    const directory = path.join(vaultPath, name);
    if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) await ensureDir(directory);
  }
  for (const [file, value] of [[REGISTRY_FILE, emptyRegistry], [VAULT_CONFIG_FILE, defaultVaultConfig]]) {
    const destination = path.join(vaultPath, file);
    if (statSync(destination, { throwIfNoEntry: false })) continue;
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

export async function compareSkillToVault({ vaultPath, sourcePath, name, ensure = true }) {
  if (ensure) await ensureVault(vaultPath);
  const files = await inspectSkillFolder(sourcePath);
  if (files.some(([, { size }]) => size > MAX_PUSHED_BYTES) && await isGitRepo(vaultPath)) {
    await assertPushableFiles(vaultPath, path.resolve(sourcePath));
  }
  const skillName = assertSafePathSegment(
    name || await readSkillName(sourcePath),
    'Skill name',
  );
  // Git on macOS commits a decomposed folder name composed, so the vault folder and every stored reference to it would diverge.
  if (skillName !== skillName.normalize('NFC')) {
    throw Object.assign(
      new Error(`Skill name ${skillName} is in decomposed Unicode, which Git can store under a different spelling on other devices. Rename ${sourcePath} or give its SKILL.md an ASCII name.`),
      { code: 'SKILLSYNC_DECOMPOSED_NAME' },
    );
  }
  if (skillName.toLowerCase() === '.git') {
    throw new Error(`Git cannot store a skill named ${skillName}. Add it under another name with --name.`);
  }
  const destination = path.join(vaultPath, 'skills', skillName);
  const sourceHash = await hashDirectory(sourcePath, { includeExecutableBits: true });
  if (!await exists(destination)) {
    return { name: skillName, path: destination, status: 'new', sourceHash };
  }
  await checkSkillFolder(destination);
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

export async function addSkillToVault(options, afterRegister) {
  return withVaultReferences(options.vaultPath, async () => {
    const added = await importSkill(options);
    // Cleanup must not see an unassigned skill between registration and installation.
    if (afterRegister) await afterRegister(added.name);
    return added;
  });
}

// Only files the vault would leave behind need a second look in the author's checkout.
async function trackCommittedIgnoredFiles({ vaultPath, sourcePath, skillPath, ignored }) {
  if (!ignored.length) return [];
  const { stdout } = await git(['ls-files', '--cached', '--ignored', '--exclude-standard', '-z'], sourcePath)
    .catch(() => ({ stdout: '' })); // The source is not in a Git checkout.
  const committed = new Set(stdout.split('\0'));
  const newlyTracked = ignored.filter((file) => committed.has(path.posix.relative(skillPath, file)));
  if (newlyTracked.length) await git(['--literal-pathspecs', 'add', '--force', '--', ...newlyTracked], vaultPath);
  return newlyTracked;
}

async function importSkill({ vaultPath, sourcePath, name, overwrite = false, keepVault = false }) {
  if (keepVault) {
    await updateSkillEntry(vaultPath, name);
    return { name, path: path.join(vaultPath, 'skills', name), status: 'kept-vault' };
  }
  forgetContent();
  const comparison = await compareSkillToVault({ vaultPath, sourcePath, name });
  if (comparison.status === 'different' && !overwrite) {
    throw new Error(`Skill already exists in vault with different content: ${comparison.name}`);
  }
  async function register() {
    const skillPath = path.posix.join('skills', comparison.name);
    const ignored = await ignoredGitPaths(vaultPath, skillPath);
    const newlyTracked = await trackCommittedIgnoredFiles({ vaultPath, sourcePath, skillPath, ignored });
    try {
      const excluded = newlyTracked.length ? undefined : ignored;
      if (comparison.status === 'identical') return await updateSkillEntry(vaultPath, comparison.name, excluded);
      const registry = await loadRegistry(vaultPath);
      registry.skills[comparison.name] = await registryEntryForSkill(
        vaultPath, comparison.name, excluded, registry.skills[comparison.name],
      );
      await saveRegistry(vaultPath, registry);
    } catch (error) {
      if (newlyTracked.length) {
        await git(['--literal-pathspecs', 'rm', '--cached', '--force', '--quiet', '--', ...newlyTracked], vaultPath);
      }
      throw error;
    }
  }
  if (comparison.status === 'identical') {
    await register();
    return { name: comparison.name, path: comparison.path, status: 'identical' };
  }
  const backup = await publishSkillChange({
    vaultPath,
    skillPath: comparison.path,
    sourcePath,
    originalName: comparison.status === 'different' ? 'original' : null,
  }, register);
  return {
    name: comparison.name,
    path: comparison.path,
    status: comparison.status === 'different' ? 'overwritten' : 'added',
    ...(backup ? { backup } : {}),
  };
}

async function prepareBackupRoot(vaultPath, history) {
  const backupRoot = await gitPrivatePath(vaultPath, history)
    || path.join(vaultPath, '.skillsync-local', history);
  await ensureDir(backupRoot);
  return { backupRoot, dev: (await stat(backupRoot)).dev };
}

// Stage on the skill's filesystem so both installation and rollback can use rename.
// Publish metadata only after the old contents and permissions have been preserved.
async function publishSkillChange({
  vaultPath, skillPath, sourcePath, originalName, originalIsDirectory = true, expected,
}, publish, batch) {
  const operation = sourcePath ? 'import' : 'deletion';
  const { backupRoot, dev } = batch ?? await prepareBackupRoot(vaultPath, sourcePath ? 'imports' : 'deleted-skills');
  const skillRoot = path.dirname(skillPath);
  const parent = await lstat(skillRoot);
  if (parent.isSymbolicLink()) {
    throw new Error(`${skillRoot} is a link. Replace it with a real folder so SkillSync cannot change files outside the vault.`);
  }
  const separateFilesystem = dev !== parent.dev;
  const staging = await mkdtemp(separateFilesystem
    ? path.join(skillRoot, sourcePath ? '.skillsync-import-' : '.skillsync-delete-')
    : path.join(backupRoot, 'skill-'));
  const replacement = path.join(staging, 'replacement');
  const original = originalName && path.join(staging, originalName);
  let backup = original;
  let backupDirectory = null;
  let preserved = false;
  let replaced = false;
  let originalMode = null;
  let replacementMode = null;
  try {
    if (separateFilesystem) await writeFile(path.join(staging, '.gitignore'), '*\n');
    if (sourcePath) {
      await copyDir(sourcePath, replacement);
      await checkSkillFolder(replacement);
      // Moving a directory between parents requires write access to its root on POSIX.
      replacementMode = await makeDirectoryWritable(replacement);
    }
    if (original) {
      if (expected) {
        const current = lstatSync(skillPath, { bigint: true });
        if (current.dev !== expected.dev || current.ino !== expected.ino || current.ctimeNs !== expected.ctimeNs) {
          throw new Error(`Skill changed during cleanup: ${skillPath}. Retry sync.`);
        }
      }
      if (originalIsDirectory) originalMode = await makeDirectoryWritable(skillPath);
      await rename(skillPath, original);
      preserved = true;
      if (originalMode !== null) await chmod(original, originalMode);
    }
    if (sourcePath) {
      await rename(replacement, skillPath);
      replaced = true;
      if (replacementMode !== null) await chmod(skillPath, replacementMode);
    }
    if (original && separateFilesystem) {
      backupDirectory = await mkdtemp(path.join(backupRoot, 'skill-'));
      backup = path.join(backupDirectory, originalName);
      await cp(original, backup, { recursive: true, dereference: false, verbatimSymlinks: true });
    }
    await publish();
  } catch (error) {
    try {
      if (replaced) {
        await makeDirectoryWritable(skillPath);
        await rename(skillPath, replacement);
        if (replacementMode !== null) await chmod(replacement, replacementMode);
      }
      if (preserved) {
        if (batch && await pathInfo(skillPath)) {
          throw new Error(`Cannot restore ${skillPath} because another entry now occupies that path.`);
        }
        if (originalIsDirectory) await makeDirectoryWritable(original);
        await rename(original, skillPath);
      }
      if (originalMode !== null) await chmod(skillPath, originalMode);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError],
        `Skill ${operation} failed: ${error.message}\nRollback failed: ${rollbackError.message}\nRecover skill files from ${staging}`);
    }
    try {
      await removeDisposableDirectory(staging);
      if (backupDirectory) await removeDisposableDirectory(backupDirectory);
    } catch (cleanupError) {
      const detail = sourcePath
        ? `The previous skill is unchanged. Could not remove staging files at ${staging}`
        : 'The skill was restored. Could not remove staging files';
      throw new AggregateError([error, cleanupError],
        `Skill ${operation} failed: ${error.message}\n${detail}: ${cleanupError.message}`);
    }
    throw error;
  }
  if (separateFilesystem && batch) batch.cleanup.push(staging);
  else if (!original || separateFilesystem) await removeDisposableDirectory(staging);
  return backup;
}

export async function ensureSkillInRegistry(vaultPath, skillName) {
  return withVaultReferences(vaultPath, () => updateSkillEntry(vaultPath, skillName));
}

async function updateSkillEntry(vaultPath, skillName, ignoredPaths) {
  assertSafePathSegment(skillName, 'Skill name');
  const registry = await loadRegistry(vaultPath);
  const previous = registry.skills[skillName];
  const previousAtPath = previous?.path === path.posix.join('skills', skillName) ? previous : undefined;
  const entry = await registryEntryForSkill(vaultPath, skillName, ignoredPaths, previousAtPath);
  if (previous?.path === entry.path && previous.hash === entry.hash && previous.updated_at) {
    return previous;
  }
  registry.skills[skillName] = entry;
  await saveRegistry(vaultPath, registry);
  return registry.skills[skillName];
}

export async function registryEntryForSkill(vaultPath, skillName, ignoredPaths, previous) {
  assertSafePathSegment(skillName, 'Skill name');
  const files = await inspectSkillFolder(path.join(vaultPath, 'skills', skillName));
  const entry = await entryForCheckedSkill(vaultPath, skillName, ignoredPaths, previous, files);
  // A bulk import registers each new skill on its own, and asking Git every time would read them all again.
  if (previous) await useStoredHashes(vaultPath, { [skillName]: entry }, { [skillName]: previous });
  return entry;
}

// Devices can hold different files for the same commit, so a changed entry records what Git stores.
async function useStoredHashes(vaultPath, entries, previousSkills) {
  const changed = Object.keys(entries).filter((name) => entries[name].hash !== previousSkills[name]?.hash);
  for (const [name, hash] of await hashStoredSkills(vaultPath, changed)) {
    const previous = previousSkills[name];
    entries[name].hash = hash;
    if (previous?.hash === hash && previous.updated_at) entries[name].updated_at = previous.updated_at;
  }
}

/**
 * Registering a skill hashes this device's files, because asking Git for each one would slow a bulk import.
 * Before the first commit of new skills, record what Git stores so that no other device has to correct it.
 */
export async function recordStoredHashesOfNewSkills(vaultPath) {
  const registry = await loadRegistry(vaultPath);
  const committed = await git(['show', `HEAD:${REGISTRY_FILE}`], vaultPath)
    .then(({ stdout }) => JSON.parse(stdout).skills ?? {})
    .catch(() => ({}));
  const added = Object.keys(registry.skills).filter((name) => !Object.hasOwn(committed, name));
  let changed = false;
  for (const [name, hash] of await hashStoredSkills(vaultPath, added)) {
    if (registry.skills[name].hash === hash) continue;
    registry.skills[name].hash = hash;
    changed = true;
  }
  if (changed) await saveRegistry(vaultPath, registry);
}

async function entryForCheckedSkill(vaultPath, skillName, ignoredPaths, previous, files) {
  const relativePath = path.posix.join('skills', skillName);
  const inspected = { files, expected: previous?.hash };
  // Retain matching legacy hashes so older devices don't rewrite unchanged registry entries.
  if (previous?.path === relativePath && previous.updated_at && typeof previous.hash === 'string'
    && previous.hash.startsWith('sha256:')) {
    const hash = await hashSyncedDirectory(vaultPath, relativePath, ignoredPaths, { legacy: true, inspected });
    if (hash === previous.hash) return { path: relativePath, hash, updated_at: previous.updated_at };
  }
  const hash = await hashSyncedDirectory(vaultPath, relativePath, ignoredPaths, { inspected });
  return {
    path: relativePath,
    hash,
    updated_at: previous?.hash === hash && previous.updated_at ? previous.updated_at : new Date().toISOString(),
  };
}

async function skillDirectories(skillsDir) {
  const entries = await readdir(skillsDir, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory())
    .map((entry) => assertSafePathSegment(entry.name, 'Skill name'));
}

export async function vaultSkillNames(vaultPath) {
  const skillsDir = path.join(vaultPath, 'skills');
  const names = await skillDirectories(skillsDir);
  return names.filter((name) => lstatSync(path.join(skillsDir, name, 'SKILL.md'), { throwIfNoEntry: false })?.isFile());
}

// Imports and deletions can finish during vault validation. Recheck membership and validate newcomers.
async function* checkedSkillFiles(vaultPath, checkedSkills) {
  const skillsDir = path.join(vaultPath, 'skills');
  for (const skillName of await skillDirectories(skillsDir)) {
    if (!statSync(path.join(skillsDir, skillName, 'SKILL.md'), { throwIfNoEntry: false })) continue;
    const files = checkedSkills?.get(skillName) ?? await inspectSkillFolder(path.join(skillsDir, skillName));
    yield [skillName, files];
  }
}

export async function previewSkillNames(vaultPath) {
  const { skillFiles } = await inspectVault(vaultPath, { verifyRegistry: false });
  const available = new Set();
  for await (const [name] of checkedSkillFiles(vaultPath, skillFiles)) available.add(name);
  return available;
}

export async function buildRegistry(vaultPath, previousSkills = {}, checkedSkills) {
  const registry = emptyRegistry();
  const ignoredPaths = await ignoredSkillPaths(vaultPath);
  for await (const [skillName, files] of checkedSkillFiles(vaultPath, checkedSkills)) {
    registry.skills[skillName] = await entryForCheckedSkill(
      vaultPath, skillName, ignoredPaths.get(skillName) ?? [], previousSkills[skillName], files,
    );
  }
  await useStoredHashes(vaultPath, registry.skills, previousSkills);
  return registry;
}

export async function rebuildRegistry(vaultPath) {
  return withVaultReferences(vaultPath, () => updateRegistry(vaultPath, { repair: true }));
}

/**
 * Some disks find a folder under other capitals or accents than the ones it has, and Git then keeps the name it
 * stored first. Rename such a folder back to its registered name. Otherwise devices register one skill under
 * two names and correct each other on every sync.
 */
async function restoreRegisteredSpellings(vaultPath, registered) {
  const skillsDir = path.join(vaultPath, 'skills');
  const listed = new Set(await readdir(skillsDir));
  const unregistered = [...listed].filter((name) => !Object.hasOwn(registered, name));
  if (!unregistered.length) return;
  for (const name of Object.keys(registered)) {
    if (listed.has(name)) continue;
    const candidates = unregistered.filter((folder) => foldedPath(folder) === foldedPath(name));
    const entry = candidates.length && await pathInfo(path.join(skillsDir, name), { bigint: true });
    if (!entry) continue;
    const [folder] = await aliasesOfSkillEntry(skillsDir, entry, candidates);
    if (folder) await rename(path.join(skillsDir, folder), path.join(skillsDir, name));
  }
}

async function updateRegistry(vaultPath, { repair = false } = {}) {
  await ensureVault(vaultPath);
  const before = await readJson(path.join(vaultPath, REGISTRY_FILE), null).catch((error) => {
    // Rebuilding repairs invalid JSON, so its previous entries are optional.
    if (repair && error instanceof SyntaxError) return null;
    throw error;
  });
  await restoreRegisteredSpellings(vaultPath, before?.skills ?? {});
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

export async function registryForSync(vaultPath) {
  const { registry: before, skillFiles } = await inspectVault(vaultPath, { verifyRegistry: false });
  const after = await buildRegistry(vaultPath, before?.skills ?? {}, skillFiles);
  return refreshIfChanged(vaultPath, before, after);
}

export async function refreshChangedRegistryEntries(vaultPath) {
  return withVaultContentCache(vaultPath, async () => {
    await ensureVault(vaultPath);
    const before = await readJson(path.join(vaultPath, REGISTRY_FILE), emptyRegistry());
    const after = await buildRegistry(vaultPath, before?.skills ?? {});
    return refreshIfChanged(vaultPath, before, after);
  });
}

// An unchanged refresh is read-only. Before publishing, rebuild from current files
// under the same lease as add, delete and pull so a stale scan cannot replace them.
function refreshIfChanged(vaultPath, before, after) {
  if (isDeepStrictEqual(before, after)) return after;
  return withVaultReferences(vaultPath, () => updateRegistry(vaultPath));
}

export async function deleteSkillFromVault({ vaultPath, skillName, eligible }) {
  assertSafePathSegment(skillName, 'Skill name');
  return withVaultReferences(vaultPath, async () => {
    // Callers can edit the checkout during approval, so read deletion state afterwards.
    if (eligible && !await eligible()) return false;
    return deleteSkill(vaultPath, skillName, Boolean(eligible));
  });
}

// The references lease protects the assignment and inventory checks until publication.
export async function deleteUnusedSkills({ vaultPath, skillNames, registry, devices, sweptPath }) {
  const folders = skillSpellings(await readdir(path.join(vaultPath, 'skills')));
  const metadata = deletionSpellings(registry, devices);
  const deleted = [];
  const originals = [];
  for (const skillName of skillNames) {
    assertSafePathSegment(skillName, 'Skill name');
    const { names, folder, requested, skillPath } = await inspectDeletionIdentity({
      vaultPath, skillName, metadata, onlyRequestedName: true, listing: folders,
    });
    if (names.size > 1) continue;
    if (folder) {
      const expected = requested ?? await lstat(skillPath, { bigint: true });
      originals.push({ skillPath, originalName: folder, originalIsDirectory: expected.isDirectory(), expected });
    }
    delete registry.skills[skillName];
    deleted.push(skillName);
  }
  if (!deleted.length) return [];
  if (sweptPath) {
    const swept = new Set(await readSweptSkills(sweptPath));
    for (const name of deleted) swept.add(name);
    await writePrivateJson(sweptPath, [...swept].sort());
  }

  // Each move wraps the next so a failure rolls them back in reverse order.
  // Only discard cross-filesystem staging copies after the registry has committed.
  const batch = originals.length ? { ...await prepareBackupRoot(vaultPath, 'deleted-skills'), cleanup: [] } : null;
  async function stage(index) {
    if (index < originals.length) {
      return publishSkillChange(originals[index], () => stage(index + 1), batch);
    }
    await writeDeviceState(vaultPath, [
      { filePath: path.join(vaultPath, REGISTRY_FILE), value: registry, write: writeJson },
    ], { publishesInventory: false });
  }
  await stage(0);
  for (const directory of batch?.cleanup ?? []) await removeDisposableDirectory(directory);
  return deleted;
}

export async function readSweptSkills(file) {
  return (await readJson(file, [])).map((name) => assertSafePathSegment(name, 'Swept skill name'));
}

// Directory listings supply the spellings. Native lookup decides whether another
// spelling designates that entry on this filesystem.
export async function aliasesOfSkillEntry(skillsDir, entry, spellings) {
  const aliases = [];
  for (const name of spellings) {
    const info = await pathInfo(path.join(skillsDir, name), { bigint: true });
    if (!info) continue;
    if (!entry.ino || !info.ino) throw new Error(`Cannot verify filesystem identity for skill: ${name}`);
    if (entry.dev === info.dev && entry.ino === info.ino) aliases.push(name);
  }
  return aliases;
}

export function skillSpellings(names) {
  const spellings = new Map();
  for (const name of names) {
    const normalized = name.normalize('NFC');
    if (!spellings.has(normalized)) spellings.set(normalized, []);
    spellings.get(normalized).push(name);
  }
  return spellings;
}

function deletionSpellings(registry, devices) {
  const names = new Set(Object.keys(registry.skills));
  for (const { installed, global_installed } of devices) {
    for (const name of Object.keys(installed)) names.add(name);
    for (const name of global_installed) names.add(name);
  }
  return skillSpellings(names);
}

async function inspectDeletionIdentity({
  vaultPath, skillName, metadata, onlyRequestedName, ambiguityOnly = false, listing,
}) {
  const skillsDir = path.join(vaultPath, 'skills');
  const normalized = skillName.normalize('NFC');
  const metadataNames = metadata.get(normalized) ?? [];
  // Only a second metadata spelling can widen the set of names we would delete.
  if (ambiguityOnly && !metadataNames.some((name) => name !== skillName)) return null;
  const folders = (listing ?? skillSpellings(await readdir(skillsDir))).get(normalized) ?? [];
  // readdir preserves case. A normalization-insensitive volume can list another spelling
  // for this path, while on Linux the two spellings can be entirely separate skills.
  const requested = await pathInfo(path.join(skillsDir, skillName), { bigint: true });
  let folder = folders.includes(skillName) ? skillName : undefined;
  if (!folder && requested) {
    const aliases = await aliasesOfSkillEntry(skillsDir, requested, folders);
    if (aliases.length === 1) folder = aliases[0];
  }
  // Keep the legacy spelling fallback for a lone folder that has no stored identity.
  if (!folder && !requested && !onlyRequestedName && !metadataNames.length && folders.length === 1) folder = folders[0];
  const names = new Set([skillName]);
  if (folder && requested) {
    const candidates = metadataNames.filter((name) => name !== skillName && (name === folder || !folders.includes(name)));
    for (const name of await aliasesOfSkillEntry(skillsDir, requested, candidates)) names.add(name);
  }
  return { folder, requested, names, skillPath: path.join(skillsDir, folder ?? skillName) };
}

export async function hasAmbiguousSkillIdentity({ vaultPath, skillName, registry, devices }) {
  const identity = await inspectDeletionIdentity({
    vaultPath, skillName, metadata: deletionSpellings(registry, devices), onlyRequestedName: true, ambiguityOnly: true,
  });
  return identity !== null && identity.names.size > 1;
}

// Returns whether anything was removed: the folder, the registry entry, or any assignment.
async function deleteSkill(vaultPath, skillName, onlyRequestedName) {
  await ensureVault(vaultPath);
  const registry = await loadRegistry(vaultPath);
  const devices = await readAssignmentManifests(vaultPath);
  const { folder, requested, names, skillPath } = await inspectDeletionIdentity({
    vaultPath, skillName, onlyRequestedName, metadata: deletionSpellings(registry, devices.map(({ desired }) => desired)),
  });
  // Approval covered only the requested registry key.
  if (onlyRequestedName && names.size > 1) return false;
  const skill = folder === undefined ? null : requested ?? await lstat(skillPath);
  const registered = [...names].some((name) => Object.hasOwn(registry.skills, name));
  const assigned = devices.some(({ desired }) => [...names].some((name) => (
    Object.hasOwn(desired.installed, name) || desired.global_installed.includes(name)
  )));
  // A plain file such as .gitignore is not a skill unless the vault recorded it as one.
  if (skill && !skill.isDirectory() && !registered && !assigned) return false;
  const publish = async () => {
    const { updates, publishesInventory } = await skillAssignmentRemovals(vaultPath, devices, names);
    for (const name of names) delete registry.skills[name];
    if (registered) {
      updates.push({ filePath: path.join(vaultPath, REGISTRY_FILE), value: registry, write: writeJson });
    }
    if (!updates.length) return false;
    await writeDeviceState(vaultPath, updates, { publishesInventory });
    return true;
  };
  if (!skill) return publish();
  await publishSkillChange({
    vaultPath, skillPath, originalName: folder, originalIsDirectory: skill.isDirectory(),
  }, publish);
  return true;
}

async function readAssignmentManifests(vaultPath) {
  const devicesDir = path.join(vaultPath, 'devices');
  const devices = [];
  for (const file of await readdir(devicesDir)) {
    if (!file.endsWith('.json')) continue;
    const filePath = path.join(devicesDir, file);
    const device = await readDeviceState(filePath);
    const desired = normalizeDesiredState(device, file.slice(0, -'.json'.length));
    devices.push({ file, filePath, device, desired });
  }
  return devices;
}

async function skillAssignmentRemovals(vaultPath, devices, names) {
  const updates = [];
  let publishesInventory = false;
  for (const { file, filePath, device, desired } of devices) {
    const { installed, global_installed: globalInstalled, device_id: deviceId } = desired;
    if (![...names].some((name) => Object.hasOwn(installed, name) || globalInstalled.includes(name))) continue;
    assertSafePathSegment(deviceId, 'Device ID');
    for (const name of names) delete installed[name];
    desired.global_installed = globalInstalled.filter((name) => !names.has(name));
    desired.generation = nextDesiredGeneration(desired.generation, deviceId);
    const statePath = path.join(vaultPath, 'state', file);
    const legacy = await exists(statePath) ? null : legacyReportedStateFromManifest(device, deviceId);
    if (legacy) {
      publishesInventory = true;
      updates.push({ filePath: statePath, value: legacy, write: writeJson });
    }
    updates.push({ filePath, value: desired, write: writeJson });
  }
  return { updates, publishesInventory };
}
