import { readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

import { assertSafePathSegment, pathInfo, readJson, writeAtomic, writePrivateJson } from './fs.js';

async function snapshotAssignment(filePath) {
  const directory = path.dirname(filePath);
  if (!(await pathInfo(directory))?.isDirectory() || await realpath(directory) !== directory) {
    throw new Error(`Expected a regular matrix assignment directory inside the vault: ${directory}`);
  }
  const info = await pathInfo(filePath);
  if (!info) return null;
  if (!info.isFile()) throw new Error(`Expected a regular matrix assignment file: ${filePath}`);
  return { bytes: (await readFile(filePath)).toString('base64'), mode: info.mode & 0o777 };
}

function assignmentPath(root, directory, deviceId) {
  if (!['devices', 'state'].includes(directory)) {
    throw new Error('Invalid matrix assignment recovery directory');
  }
  return path.join(root, directory, `${assertSafePathSegment(deviceId, 'Device ID')}.json`);
}

function validSnapshot(value) {
  return typeof value?.bytes === 'string'
    && Buffer.from(value.bytes, 'base64').toString('base64') === value.bytes
    && Number.isInteger(value.mode) && value.mode >= 0 && value.mode <= 0o777;
}

function sameSnapshot(current, expected) {
  return current?.bytes === expected?.bytes && current?.mode === expected?.mode;
}

function assertStagedVersion(current, staged, filePath, journal) {
  if (!sameSnapshot(current, staged)) {
    throw new Error(`Matrix assignment recovery found changes in ${filePath}. Review the file and the retained recovery record at ${journal} before continuing.`);
  }
}

async function writeSnapshot(filePath, { bytes, mode }) {
  await writeAtomic(filePath, Buffer.from(bytes, 'base64'), { mode });
}

export async function recoverMatrixAssignments({ vaultPath, journal, readHead, beginReports, finishReports }) {
  const journalInfo = await pathInfo(journal);
  if (!journalInfo) return;
  if (!journalInfo.isFile()) throw new Error(`Expected a regular matrix assignment recovery file: ${journal}`);
  const checkpoint = await readJson(journal).catch((error) => {
    throw new Error(`Could not read matrix assignment recovery at ${journal}: ${error.message}`, { cause: error });
  });
  if (checkpoint?.version !== 1 || typeof checkpoint.root !== 'string'
    || !Array.isArray(checkpoint.entries) || !checkpoint.entries.length
    || (checkpoint.head !== null && (typeof checkpoint.head !== 'string'
      || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(checkpoint.head)))) {
    throw new Error(`Invalid matrix assignment recovery state at ${journal}`);
  }

  const { entries, head, root } = checkpoint;
  const assertOriginalCheckout = async () => {
    if (await realpath(vaultPath) !== root || await readHead() !== head) {
      throw new Error(`The vault path or Git HEAD changed since the matrix save. Review the retained recovery record at ${journal} before continuing.`);
    }
  };
  await assertOriginalCheckout();

  const seen = new Set();
  const pending = [];
  for (const entry of entries) {
    const filePath = assignmentPath(root, entry?.directory, entry?.deviceId);
    const { before, after } = entry;
    if (seen.has(filePath) || (before !== null && !validSnapshot(before)) || !validSnapshot(after)) {
      throw new Error(`Invalid matrix assignment recovery entry for ${filePath}`);
    }
    seen.add(filePath);
    const current = await snapshotAssignment(filePath);
    if (sameSnapshot(current, before)) continue;
    assertStagedVersion(current, after, filePath, journal);
    pending.push({ filePath, before, after });
  }

  const reports = entries.some(({ directory }) => directory === 'state');
  if (reports) await beginReports();
  const failures = [];
  for (const { filePath, before, after } of pending.reverse()) {
    try {
      await assertOriginalCheckout();
      const current = await snapshotAssignment(filePath);
      if (sameSnapshot(current, before)) continue;
      assertStagedVersion(current, after, filePath, journal);
      if (before === null) await rm(filePath);
      else await writeSnapshot(filePath, before);
    } catch (error) {
      failures.push(new Error(`Could not restore ${filePath}: ${error.message}`, { cause: error }));
    }
  }
  if (failures.length) {
    throw new AggregateError(failures,
      `Matrix assignment recovery remains pending at ${journal}: ${failures.map(({ message }) => message).join('; ')}`);
  }
  if (reports) await finishReports();
  await rm(journal);
}

export async function writeMatrixAssignments(options, updates) {
  const { vaultPath, journal, readHead, beginReports, finishReports } = options;
  if (!updates.length) return;
  const root = await realpath(vaultPath);
  const entries = await Promise.all(updates.map(async ({ directory, deviceId, value }) => {
    const before = await snapshotAssignment(assignmentPath(root, directory, deviceId));
    return {
      directory, deviceId, before,
      after: {
        bytes: Buffer.from(`${JSON.stringify(value, null, 2)}\n`).toString('base64'),
        mode: before?.mode ?? (0o666 & ~process.umask()),
      },
    };
  }));
  await writePrivateJson(journal, { version: 1, root, head: await readHead(), entries });

  try {
    const reports = entries.some(({ directory }) => directory === 'state');
    if (reports) await beginReports();
    for (const { directory, deviceId, before, after } of entries) {
      const filePath = assignmentPath(root, directory, deviceId);
      if (!sameSnapshot(await snapshotAssignment(filePath), before)) {
        throw new Error(`Matrix assignment file changed before it could be saved: ${filePath}`);
      }
      await writeSnapshot(filePath, after);
    }
    if (reports) await finishReports();
    await rm(journal);
  } catch (error) {
    try {
      await recoverMatrixAssignments(options);
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError],
        `${error.message}\nMatrix assignment recovery also failed: ${recoveryError.message}`, { cause: error });
    }
    throw error;
  }
}
