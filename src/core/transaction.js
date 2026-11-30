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
  readdir,
  readlink,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  assertSafePathSegment,
  ensureDir,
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

async function transactionRoot(vaultPath) {
  return await gitPrivatePath(vaultPath, 'transactions')
    || path.join(vaultPath, '.skillsync-local', 'transactions');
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
    for (const [index, { destination }] of operations.entries()) {
      entries.push(await captureEntry(destination, backupPath, index));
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

async function replaceProjection(destination, stage) {
  await ensureDir(path.dirname(destination));
  const temporary = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.skillsync-${randomUUID()}.tmp`,
  );
  if (await pathInfo(temporary)) throw new Error(`Temporary projection path already exists: ${temporary}`);
  try {
    await stage(temporary);
    await removeProjectionPath(destination);
    await rename(temporary, destination);
  } finally {
    await removeProjectionPath(temporary);
  }
}

async function replaceWithCopy(source, destination, marker) {
  return replaceProjection(destination, async (temporary) => {
    await cp(source, temporary, { recursive: true, force: true, dereference: false, verbatimSymlinks: true });
    if (marker !== undefined) {
      const mode = await makeDirectoryWritable(temporary);
      await writeFile(
        path.join(temporary, '.skillsync-owned.json'),
        `${JSON.stringify(marker, null, 2)}\n`,
      );
      if (mode !== null) await chmod(temporary, mode);
    }
  });
}

async function replaceWithSymlink(source, destination, explicitLink = null) {
  return replaceProjection(destination, async (temporary) => {
    const link = explicitLink || path.relative(
      await realpath(path.dirname(destination)),
      await realpath(source),
    );
    await symlink(link, temporary, 'dir');
  });
}

async function applyOperation(operation) {
  if (operation.type === 'remove') {
    await removeProjectionPath(operation.destination);
    return;
  }
  if (operation.type === 'copy') {
    await replaceWithCopy(operation.source, operation.destination, operation.marker);
    return;
  }
  await replaceWithSymlink(operation.source, operation.destination);
}

function validateManifest(backupPath, manifest, deviceId) {
  if (!manifest
    || manifest.version !== BACKUP_VERSION
    || manifest.device_id !== deviceId
    || !Array.isArray(manifest.roots)
    || !Array.isArray(manifest.entries)) {
    throw new Error('Invalid projection backup manifest');
  }
  const roots = normalizeRoots(manifest.roots);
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
  }
  return roots;
}

async function preflightBackup(backupPath, manifest, deviceId, allowedRoots) {
  const roots = validateManifest(backupPath, manifest, deviceId);
  if (roots.some((root) => !allowedRoots.includes(root))) {
    throw new Error('Projection backup references an unapproved target');
  }
  for (const entry of manifest.entries) {
    if (entry.type !== 'file' && entry.type !== 'directory') continue;
    const info = await pathInfo(path.resolve(entry.stored));
    if (entry.type === 'file' && !info?.isFile()) {
      throw new Error('Projection backup file is missing or invalid');
    }
    if (entry.type === 'directory' && !info?.isDirectory()) {
      throw new Error('Projection backup directory is missing or invalid');
    }
  }
}

async function restoreBackup(backupPath, manifest, deviceId, allowedRoots) {
  await preflightBackup(backupPath, manifest, deviceId, allowedRoots);
  for (const entry of manifest.entries) {
    if (entry.type === 'missing') {
      await removeProjectionPath(entry.destination);
      continue;
    }
    if (entry.type === 'symlink') {
      await replaceWithSymlink('', entry.destination, entry.link);
      continue;
    }
    const stored = path.resolve(entry.stored || '');
    if (entry.type === 'file') {
      await replaceProjection(entry.destination, async (temporary) => {
        await copyFile(stored, temporary);
        await chmod(temporary, entry.mode);
      });
      continue;
    }
    await replaceWithCopy(stored, entry.destination);
  }
}

async function updateManifest(backupPath, manifest, state) {
  const updated = { ...manifest, state };
  await writePrivateJson(path.join(backupPath, 'manifest.json'), updated);
  return updated;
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
    await updateManifest(backupPath, manifest, 'applied');
    await removePath(markerPath);
    return;
  }
  await restoreBackup(backupPath, manifest, deviceId, allowedRoots);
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
      validateManifest(backup, manifest, deviceId);
    } catch {
      // Keep damaged records for inspection. They cannot displace a known backup.
      continue;
    }
    if (retained < BACKUP_LIMIT) retained++;
    else await removeProjectionPath(backup);
  }
}

async function withLock(root, allowedRoots, callback) {
  return withDirectoryLease(root, { recover: () => recoverInterrupted(root, allowedRoots) }, callback);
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
  const allowedRoots = normalizeRoots(roots);
  const root = await transactionRoot(vaultPath);
  return withLock(root, allowedRoots, async () => {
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
        await applyOperation(operation);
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
        await restoreBackup(backupPath, manifest, deviceId, allowedRoots);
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

async function rollbackBackup({ root, deviceId, allowedRoots, backupId: id }) {
  const backupPath = path.join(
    root,
    'backups',
    assertSafePathSegment(deviceId, 'Device ID'),
    assertSafePathSegment(id, 'Backup ID'),
  );
  const manifest = await readJson(path.join(backupPath, 'manifest.json'));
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
  const allowedRoots = normalizeRoots(roots);
  const root = await transactionRoot(vaultPath);
  return withLock(root, allowedRoots, () => rollbackBackup({
    root,
    deviceId,
    allowedRoots,
    backupId: id,
  }));
}

export async function rollbackLatestFilesystemBackup({ vaultPath, deviceId, roots }) {
  const allowedRoots = normalizeRoots(roots);
  const root = await transactionRoot(vaultPath);
  return withLock(root, allowedRoots, async () => {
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
      });
    }
    throw new Error('No projection backup is available to roll back');
  });
}
