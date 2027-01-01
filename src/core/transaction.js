import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  OWNERSHIP_MARKER,
  assertSafePathSegment,
  ensureDir,
  hashDirectory,
  pathInfo,
  readJson,
  removePath,
  writePrivateJson,
} from './fs.js';
import { gitPrivatePath } from './git.js';
import { withDirectoryLease } from './lease.js';

const BACKUP_VERSION = 1;
const BACKUP_LIMIT = 10;

async function makeDirectoryWritable(directory) {
  try {
    await access(directory, constants.W_OK);
    return null;
  } catch (error) {
    if (error.code !== 'EACCES') throw error;
    const info = await lstat(directory);
    if (!info.isDirectory()) throw error;
    const mode = info.mode & 0o7777;
    await chmod(directory, mode | 0o200);
    return mode;
  }
}

async function makeDirectoriesRemovable(targetPath) {
  const info = await pathInfo(targetPath);
  if (!info?.isDirectory()) return;
  await makeDirectoryWritable(targetPath);
  for (const entry of await readdir(targetPath, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeDirectoriesRemovable(path.join(targetPath, entry.name));
  }
}

async function removeProjectionPath(targetPath) {
  // Unlock these backed-up or disposable trees before rm, which can reject
  // while sibling unlinks are still running at the same path.
  await makeDirectoriesRemovable(targetPath);
  await removePath(targetPath);
}

function normalizeRoots(roots) {
  return [...new Set(roots.map((root) => path.resolve(root)))].sort();
}

function validateDestination(destination, roots) {
  const resolved = path.resolve(destination);
  if (!roots.some((root) => path.dirname(resolved) === root)) {
    throw new Error(`Projection destination is outside an approved target: ${destination}`);
  }
  return resolved;
}

function validateOperations(operations, roots) {
  if (!Array.isArray(operations)) throw new Error('Projection plan must be an array');
  const destinations = new Set();
  for (const operation of operations) {
    if (!['copy', 'remove', 'symlink'].includes(operation.type)) {
      throw new Error(`Unsupported projection operation: ${operation.type}`);
    }
    const destination = validateDestination(operation.destination, roots);
    if (destinations.has(destination)) {
      throw new Error(`Duplicate projection destination: ${destination}`);
    }
    destinations.add(destination);
    if (operation.type !== 'remove' && !operation.source) {
      throw new Error(`Projection source is required: ${destination}`);
    }
  }
}

async function readBackupIds(deviceRoot) {
  const entries = await readdir(deviceRoot, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function backupId(deviceRoot) {
  let time = Date.now();
  for (const id of await readBackupIds(deviceRoot)) {
    const parts = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})-/.exec(id);
    if (!parts) continue;
    const [, year, month, day, hour, minute, second, millisecond] = parts;
    const previous = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}.${millisecond}Z`);
    if (Number.isFinite(previous)) time = Math.max(time, previous + 1);
  }
  // Keep creation order even when the wall clock moves backward.
  const timestamp = new Date(time).toISOString().replace(/[-:.TZ]/g, '');
  if (timestamp.length !== 17) throw new Error('Backup history timestamps cannot be advanced');
  return `${timestamp}-${randomUUID()}`;
}

async function captureEntry(destination, backupPath, index) {
  const info = await pathInfo(destination);
  const entry = { destination };
  if (!info) return { ...entry, type: 'missing' };
  if (info.isSymbolicLink()) {
    return { ...entry, type: 'symlink', link: await readlink(destination) };
  }

  const relative = path.posix.join('entries', String(index));
  const stored = path.join(backupPath, relative);
  await ensureDir(path.dirname(stored));
  if (info.isDirectory()) {
    await cp(destination, stored, { recursive: true, force: true, dereference: false, verbatimSymlinks: true });
    return { ...entry, type: 'directory', stored };
  }
  if (info.isFile()) {
    await copyFile(destination, stored);
    await chmod(stored, info.mode & 0o777);
    return { ...entry, type: 'file', stored, mode: info.mode & 0o777 };
  }
  throw new Error(`Cannot back up unsupported projection path: ${destination}`);
}

async function createBackup(root, deviceId, roots, operations) {
  const deviceRoot = path.join(root, 'backups', assertSafePathSegment(deviceId, 'Device ID'));
  const id = await backupId(deviceRoot);
  const backupPath = path.join(deviceRoot, id);
  await mkdir(deviceRoot, { recursive: true, mode: 0o700 });
  await mkdir(backupPath, { mode: 0o700 });
  const manifest = await captureSnapshot(backupPath, {
    version: BACKUP_VERSION, device_id: deviceId, created_at: new Date().toISOString(),
    state: 'in-progress', roots,
  }, operations);
  return { backupPath, manifest };
}

async function captureSnapshot(backupPath, metadata, operations) {
  try {
    const entries = [];
    for (const [index, { destination, type, source, marker }] of operations.entries()) {
      const entry = await captureEntry(destination, backupPath, index);
      if (type === 'symlink' && source) entry.deployed_source = await realpath(source);
      if (type === 'copy') entry.deployed_marker = marker;
      if (type === 'remove') entry.deployed_missing = true;
      entries.push(entry);
    }
    const manifest = { ...metadata, id: path.basename(backupPath), entries };
    await writePrivateJson(path.join(backupPath, 'manifest.json'), manifest);
    return manifest;
  } catch (error) {
    // The projections are still untouched. An unfinished capture has no recovery value.
    await removeProjectionPath(backupPath).catch((cleanupError) => {
      throw new AggregateError([error, cleanupError],
        `Backup failed: ${error.message}\nCould not remove incomplete backup: ${cleanupError.message}`, { cause: error });
    });
    throw error;
  }
}

// Named after the unique backup, so recovery can find what an interrupted copy left in a target.
const stagedPath = (destination, id) => path.join(path.dirname(destination), `.skillsync-${id}.tmp`);
const discardedPath = (destination, id) => path.join(path.dirname(destination), `.skillsync-${id}.discard.tmp`);
const displacedPath = (destination, id, index) => path.join(path.dirname(destination), `.skillsync-${id}-${index}.old.tmp`);

const hashExactly = (directory, exclude) => hashDirectory(directory, { exclude, includeExecutableBits: true, fresh: true });

async function matchesBackup(filePath, entry) {
  const info = await lstat(filePath);
  if (entry.type === 'symlink') return info.isSymbolicLink() && await readlink(filePath) === entry.link;
  if (entry.type === 'file') return info.isFile() && (await readFile(filePath)).equals(await readFile(entry.stored));
  if (entry.type !== 'directory' || !info.isDirectory()) return false;
  return await hashExactly(filePath) === await hashExactly(entry.stored);
}

async function putBack(displaced, destination) {
  if (await pathInfo(destination)) {
    throw new Error(`Cannot restore ${displaced}: ${destination} is occupied. Both paths were kept.`);
  }
  await rename(displaced, destination);
}

async function publishIfVacant(destination, publish) {
  if (await pathInfo(destination)) return false;
  try {
    await publish();
    return true;
  } catch (error) {
    if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(error.code) && await pathInfo(destination)) return false;
    throw error;
  }
}

async function swapProjection(destination, id, publish, backup) {
  const discard = discardedPath(destination, id);
  await removeProjectionPath(discard);
  const recovering = backup?.keepEdits;
  const expectedMissing = recovering ? backup.deployed_missing : backup?.type === 'missing';
  const changed = () => new Error(`${destination} changed while sync was updating it. The change is still there. Sync again.`);
  // Until the backup matches, this can be the only copy of an edit. Keep its destination identifiable.
  let previous = backup ? displacedPath(destination, id, backup.index) : discard;
  const existed = !expectedMissing && await rename(destination, previous).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  try {
    if (existed && backup) {
      if (recovering) {
        if (!await isUneditedDeployment(backup, previous)) return putBack(previous, destination);
      } else if (!await matchesBackup(previous, backup)) {
        throw changed();
      }
      await rename(previous, discard);
      previous = discard;
    }
    if (publish && !await publishIfVacant(destination, publish) && !recovering) throw changed();
  } catch (error) {
    if (existed) {
      if (previous === discard && await pathInfo(destination)) await removeProjectionPath(discard);
      else await putBack(previous, destination);
    }
    throw error;
  }
  if (existed) await removeProjectionPath(discard);
}

async function replaceProjection(destination, id, stage, backup) {
  await ensureDir(path.dirname(destination));
  const temporary = stagedPath(destination, id);
  await removeProjectionPath(temporary);
  try {
    await stage(temporary);
    await swapProjection(destination, id, () => rename(temporary, destination), backup);
  } finally {
    await removeProjectionPath(temporary);
  }
}

async function replaceWithCopy(source, destination, id, { marker, backup } = {}) {
  return replaceProjection(destination, id, async (temporary) => {
    await cp(source, temporary, { recursive: true, force: true, dereference: false, verbatimSymlinks: true });
    if (marker !== undefined) {
      const mode = await makeDirectoryWritable(temporary);
      await writeFile(
        path.join(temporary, OWNERSHIP_MARKER),
        `${JSON.stringify(marker, null, 2)}\n`,
      );
      if (mode !== null) await chmod(temporary, mode);
    }
  }, backup);
}

async function deploymentLink(destination, source) {
  return path.relative(await realpath(path.dirname(destination)), source);
}

async function replaceWithSymlink(destination, id, { link, backup }) {
  await ensureDir(path.dirname(destination));
  const target = link ?? await deploymentLink(destination, backup.deployed_source);
  return swapProjection(destination, id, () => symlink(target, destination, 'dir'), backup);
}

async function applyOperation({ type, source, destination, marker }, id, backup) {
  if (type === 'remove') return swapProjection(destination, id, null, backup);
  if (type === 'copy') return replaceWithCopy(source, destination, id, { marker, backup });
  return replaceWithSymlink(destination, id, { backup });
}

async function preflightBackup(backupPath, manifest, deviceId, allowedRoots) {
  if (!manifest
    || manifest.version !== BACKUP_VERSION
    || manifest.device_id !== deviceId
    || !Array.isArray(manifest.roots)
    || !Array.isArray(manifest.entries)) {
    throw new Error('Invalid projection backup manifest');
  }
  const roots = normalizeRoots(manifest.roots);
  if (allowedRoots && roots.some((root) => !allowedRoots.includes(root))) {
    throw new Error('Projection backup references an unapproved target');
  }
  if (manifest.id !== path.basename(backupPath)) {
    throw new Error('Projection backup ID does not match its directory');
  }
  const destinations = new Set();
  for (const entry of manifest.entries) {
    if (!entry || !['directory', 'file', 'missing', 'symlink'].includes(entry.type)) {
      throw new Error('Invalid projection backup entry');
    }
    const destination = validateDestination(entry.destination, roots);
    if (destinations.has(destination)) throw new Error('Duplicate projection backup entry');
    destinations.add(destination);
    if (entry.type === 'missing') continue;
    if (entry.type === 'symlink') {
      if (typeof entry.link !== 'string' || !entry.link) {
        throw new Error('Invalid projection backup symlink');
      }
      continue;
    }
    const stored = path.resolve(entry.stored || '');
    if (!stored.startsWith(path.resolve(backupPath) + path.sep)) {
      throw new Error('Projection backup entry escapes its backup directory');
    }
    if (entry.type === 'file'
      && (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777)) {
      throw new Error('Projection backup file mode is invalid');
    }
    const info = await pathInfo(stored);
    if (entry.type === 'file' && !info?.isFile()) {
      throw new Error('Projection backup file is missing or invalid');
    }
    if (entry.type === 'directory' && !info?.isDirectory()) {
      throw new Error('Projection backup directory is missing or invalid');
    }
  }
}

// Whether restoring a backup over this path loses nothing. Deployed copies carry the hash they were written with.
async function isUneditedDeployment({ destination, deployed_source, deployed_marker, deployed_missing }, file) {
  const info = await pathInfo(file);
  if (!info) return true;
  if (deployed_missing) return false;
  if (info.isSymbolicLink()) {
    return Boolean(deployed_source) && await readlink(file) === await deploymentLink(destination, deployed_source);
  }
  if (!info.isDirectory() || deployed_source) return false;
  const markerPath = path.join(file, OWNERSHIP_MARKER);
  if (!(await pathInfo(markerPath))?.isFile()) return false;
  const marker = await readJson(markerPath, null).catch(() => null);
  // Older backups recorded only symlink destinations.
  if (deployed_marker && !isDeepStrictEqual(marker, deployed_marker)) return false;
  return Boolean(marker) && await hashExactly(file, [OWNERSHIP_MARKER]) === marker.source_hash;
}

async function restoreBackup(backupPath, manifest, deviceId, allowedRoots, { keepEdits = false } = {}) {
  await preflightBackup(backupPath, manifest, deviceId, allowedRoots);
  for (const [index, entry] of manifest.entries.entries()) {
    const backup = keepEdits ? { ...entry, index, keepEdits } : undefined;
    if (keepEdits) {
      const displaced = displacedPath(entry.destination, manifest.id, index);
      if (await pathInfo(displaced)) await putBack(displaced, entry.destination);
      // Recovery can reach a copy the interrupted sync never touched. Replacing
      // it would disconnect editors that still have its files open.
      if (entry.type === 'directory' && await pathInfo(entry.destination) && await matchesBackup(entry.destination, entry)) continue;
      if (!await isUneditedDeployment(entry, entry.destination)) continue;
    }
    if (entry.type === 'missing') {
      if (keepEdits) await swapProjection(entry.destination, manifest.id, null, backup);
      else await removeProjectionPath(entry.destination);
      continue;
    }
    if (entry.type === 'symlink') {
      await replaceWithSymlink(entry.destination, manifest.id, { link: entry.link, backup });
      continue;
    }
    const stored = path.resolve(entry.stored || '');
    if (entry.type === 'file') {
      await replaceProjection(entry.destination, manifest.id, async (temporary) => {
        await copyFile(stored, temporary);
        await chmod(temporary, entry.mode);
      }, backup);
      continue;
    }
    await replaceWithCopy(stored, entry.destination, manifest.id, { backup });
  }
}

async function updateManifest(backupPath, manifest, state) {
  const updated = { ...manifest, state };
  await writePrivateJson(path.join(backupPath, 'manifest.json'), updated);
  return updated;
}

async function removeStaged(entries, id) {
  const staged = new Set(entries.flatMap(({ destination }) => [stagedPath(destination, id), discardedPath(destination, id)]));
  for (const file of staged) await removeProjectionPath(file);
}

async function recoverInterrupted(root, allowedRoots) {
  const markerPath = path.join(root, 'in-progress.json');
  const marker = await readJson(markerPath, null);
  if (!marker) return;
  if (![1, 2].includes(marker.version)) throw new Error('Invalid projection recovery marker');
  const deviceId = assertSafePathSegment(marker.device_id, 'Device ID');
  const id = assertSafePathSegment(marker.backup_id, 'Backup ID');
  const backupPath = path.join(root, 'backups', deviceId, id);
  const manifest = await readJson(path.join(backupPath, 'manifest.json'));
  if (marker.version === 2) {
    const snapshotId = assertSafePathSegment(marker.rollback_snapshot, 'Rollback snapshot ID');
    const snapshotPath = path.join(backupPath, snapshotId);
    const snapshot = await readJson(path.join(snapshotPath, 'manifest.json'));
    // Rollback can use a historical target previously approved in the original backup.
    await restoreBackup(snapshotPath, snapshot, deviceId, normalizeRoots(manifest.roots));
    for (const staged of [id, snapshotId]) await removeStaged(snapshot.entries, staged);
    await updateManifest(backupPath, manifest, 'applied');
    await removePath(markerPath);
    return;
  }
  await restoreBackup(backupPath, manifest, deviceId, allowedRoots, { keepEdits: true });
  await removeStaged(manifest.entries, id);
  await updateManifest(backupPath, manifest, 'recovered');
  await removePath(markerPath);
}

async function pruneBackups(root, deviceId, activeBackupId) {
  const deviceRoot = path.join(root, 'backups', deviceId);
  const ids = await readBackupIds(deviceRoot);
  if (ids.length <= BACKUP_LIMIT) return;
  let retained = 1; // Reserve the active backup for reconciliation rollback.
  for (const id of ids.sort().reverse()) {
    if (id === activeBackupId) continue;
    const backup = path.join(deviceRoot, id);
    // A crash during capture can leave a directory without a completed manifest.
    const manifest = await readJson(path.join(backup, 'manifest.json'), null).catch((error) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    if (!['applied', 'recovered', 'rolled-back'].includes(manifest?.state)) continue;
    try {
      await preflightBackup(backup, manifest, deviceId);
    } catch {
      // Keep damaged records for inspection. They cannot displace a known backup.
      continue;
    }
    if (retained < BACKUP_LIMIT) retained++;
    else await removeProjectionPath(backup);
  }
}

async function transactionRoot(vaultPath) {
  return await gitPrivatePath(vaultPath, 'transactions') || path.join(vaultPath, '.skillsync-local', 'transactions');
}

async function withLock(vaultPath, roots, callback) {
  const allowedRoots = normalizeRoots(roots);
  const root = await transactionRoot(vaultPath);
  return withDirectoryLease(root, { recover: () => recoverInterrupted(root, allowedRoots) },
    () => callback(root, allowedRoots));
}

export async function recoverFilesystemPlan({ vaultPath, roots }) {
  const marker = path.join(await transactionRoot(vaultPath), 'in-progress.json');
  if (await pathInfo(marker)) await withLock(vaultPath, roots, () => {});
}

export async function applyFilesystemPlan({
  vaultPath,
  deviceId,
  roots,
  operations = [],
  plan,
  fault,
  afterApply,
}) {
  return withLock(vaultPath, roots, async (root, allowedRoots) => {
    const plannedOperations = plan ? await plan() : operations;
    validateOperations(plannedOperations, allowedRoots);
    if (!plannedOperations.length) {
      await afterApply?.();
      return { applied: false, backupId: null, operations: plannedOperations };
    }
    const { backupPath, manifest } = await createBackup(
      root,
      deviceId,
      allowedRoots,
      plannedOperations,
    );
    const markerPath = path.join(root, 'in-progress.json');
    const marker = {
      version: 1,
      device_id: deviceId,
      backup_id: manifest.id,
    };
    await writePrivateJson(markerPath, marker);
    let reconciling = false;
    try {
      for (const [index, operation] of plannedOperations.entries()) {
        await applyOperation(operation, manifest.id, { ...manifest.entries[index], index });
        if (fault) await fault(index, operation);
      }
      await updateManifest(backupPath, manifest, 'applied');
      await removePath(markerPath);
      await pruneBackups(root, deviceId, manifest.id);
      // Finish all fallible bookkeeping before reconciliation publishes its report.
      reconciling = true;
      await afterApply?.();
      return { applied: true, backupId: manifest.id, operations: plannedOperations };
    } catch (error) {
      const recoveryErrors = [];
      // Reconciliation can fail after finalization removed the original marker.
      // Journal the restore first, but still try to restore if journaling fails.
      await writePrivateJson(markerPath, marker).catch((journalError) => {
        recoveryErrors.push(new Error(`Projection recovery marker could not be saved: ${journalError.message}`, {
          cause: journalError,
        }));
      });
      try {
        await restoreBackup(backupPath, manifest, deviceId, allowedRoots, { keepEdits: true });
        await updateManifest(backupPath, manifest, 'rolled-back');
        await removePath(markerPath);
      } catch (rollbackError) {
        recoveryErrors.push(new Error(`Projection rollback also failed: ${rollbackError.message}`, {
          cause: rollbackError,
        }));
      }
      if (recoveryErrors.length) {
        throw new AggregateError([error, ...recoveryErrors],
          `Projection apply failed: ${error.message}\n${recoveryErrors.map((failure) => failure.message).join('\n')}`, {
            cause: error,
          });
      }
      if (reconciling) throw error;
      throw new Error(`Projection apply failed and was rolled back: ${error.message}`, { cause: error });
    }
  });
}

async function rollbackBackup({ root, deviceId, allowedRoots, backupId: id, selectedManifest }) {
  const backupPath = path.join(
    root,
    'backups',
    assertSafePathSegment(deviceId, 'Device ID'),
    assertSafePathSegment(id, 'Backup ID'),
  );
  const manifest = selectedManifest ?? await readJson(path.join(backupPath, 'manifest.json'));
  if (manifest.state !== 'applied') throw new Error(`Projection backup is not available: ${id}`);
  await preflightBackup(backupPath, manifest, deviceId, allowedRoots);
  // Keep what rollback replaces, which can include edits made after the apply.
  const replacedPath = await mkdtemp(path.join(backupPath, 'replaced-'));
  const snapshot = await captureSnapshot(replacedPath, manifest, manifest.entries);
  const markerPath = path.join(root, 'in-progress.json');
  await writePrivateJson(markerPath, {
    version: 2, device_id: deviceId, backup_id: id, rollback_snapshot: snapshot.id,
  });
  try {
    await restoreBackup(backupPath, manifest, deviceId, allowedRoots);
    await updateManifest(backupPath, manifest, 'rolled-back');
    await removePath(markerPath);
  } catch (error) {
    await recoverInterrupted(root, allowedRoots).catch((recoveryError) => {
      throw new AggregateError([error, recoveryError],
        `Projection rollback failed: ${error.message}\nRecovery also failed: ${recoveryError.message}`, {
          cause: error,
        });
    });
    throw error;
  }
  return {
    backupId: id,
    restored: manifest.entries.length,
    replacedPath: snapshot.entries.some((entry) => entry.stored) ? replacedPath : null,
  };
}

export async function rollbackFilesystemBackup({
  vaultPath,
  deviceId,
  roots,
  backupId: id,
}) {
  return withLock(vaultPath, roots, (root, allowedRoots) => rollbackBackup({
    root,
    deviceId,
    allowedRoots,
    backupId: id,
  }));
}

export async function rollbackLatestFilesystemBackup({ vaultPath, deviceId, roots }) {
  return withLock(vaultPath, roots, async (root, allowedRoots) => {
    const deviceRoot = path.join(root, 'backups', assertSafePathSegment(deviceId, 'Device ID'));
    const ids = await readBackupIds(deviceRoot);
    const missing = Symbol('missing backup manifest');
    for (const id of ids.sort((left, right) => right.localeCompare(left))) {
      const manifest = await readJson(
        path.join(deviceRoot, id, 'manifest.json'),
        missing,
      ).catch((error) => {
        throw new Error(`Could not read projection backup ${id}: ${error.message}`, { cause: error });
      });
      if (manifest === missing || ['in-progress', 'recovered', 'rolled-back'].includes(manifest?.state)) continue;
      if (manifest?.state !== 'applied' || !Array.isArray(manifest.roots)
        || manifest.roots.some((root) => typeof root !== 'string')) {
        throw new Error(`Invalid projection backup manifest: ${id}`);
      }
      // Local-only backups retain roots that were device-approved when captured.
      return rollbackBackup({
        root,
        deviceId,
        allowedRoots: normalizeRoots([...allowedRoots, ...manifest.roots]),
        backupId: id,
        selectedManifest: manifest,
      });
    }
    throw new Error('No projection backup is available to roll back');
  });
}
