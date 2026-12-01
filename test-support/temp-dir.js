import { chmod, lstat, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

export const permissionsRequired = { skip: !process.getuid || process.getuid() === 0 };

async function makeWritable(directory) {
  const info = await lstat(directory).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info?.isDirectory()) return;
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeWritable(path.join(directory, entry.name));
  }
}

export async function removeTestDirectory(directory, { restoreWritePermissions = false } = {}) {
  if (restoreWritePermissions) await makeWritable(directory);
  await rm(directory, { recursive: true, force: true, maxRetries: 3 });
}

export async function tempDir(t = { after }, prefix = 'skillsync-test-', {
  parent = tmpdir(),
  restoreWritePermissions = false,
} = {}) {
  const directory = await mkdtemp(path.join(parent, prefix));
  t.after(() => removeTestDirectory(directory, { restoreWritePermissions }));
  return directory;
}

export async function crossFilesystemTempDir(t, reference, prefix, options) {
  const parent = '/dev/shm';
  const { dev } = await stat(reference);
  try {
    if ((await stat(parent)).dev !== dev) return await tempDir(t, prefix, { ...options, parent });
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EROFS'].includes(error.code)) throw error;
  }
  t.skip('requires writable /dev/shm on another filesystem');
  return null;
}
