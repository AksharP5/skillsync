import { chmod, cp, link, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function expandHome(value) {
  if (!value) return value;
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2));
  return value;
}

export async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function ensureDir(dirPath) {
  await mkdir(dirPath, { recursive: true });
}

export async function readOptionalFile(filePath) {
  return readFile(filePath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

export async function readJson(filePath, fallback = undefined) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

export async function pathInfo(filePath, options) {
  return lstat(filePath, options).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

export async function writeAtomic(filePath, content, { private: privateFile = false, exclusive = false, mode } = {}) {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true, mode: privateFile ? 0o700 : 0o777 });
  if (privateFile) await chmod(directory, 0o700);
  const temporary = path.join(directory, `.skillsync-${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: privateFile ? 0o600 : mode ?? 0o666 });
    // Creation honors the process umask. Set the original permissions before publication.
    if (!privateFile && mode !== undefined) await chmod(temporary, mode);
    if (exclusive) {
      await link(temporary, filePath);
      await rm(temporary);
    } else {
      await rename(temporary, filePath);
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch((cleanupError) => {
      throw new AggregateError([error, cleanupError],
        `${error.message}\nCould not remove temporary file ${temporary}: ${cleanupError.message}`, { cause: error });
    });
    throw error;
  }
  if (privateFile) await chmod(filePath, 0o600);
}

export async function writeJson(filePath, value, options) {
  await writeAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

export async function writePrivateJson(filePath, value) {
  await writeAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, { private: true });
}

export async function copyDir(source, destination) {
  await ensureDir(path.dirname(destination));
  const sourceRoot = path.resolve(source);
  await cp(source, destination, {
    recursive: true,
    force: true,
    dereference: false,
    filter: (candidate) => (
      path.resolve(candidate) === sourceRoot
      || !['.DS_Store', '.git'].includes(path.basename(candidate))
    ),
  });
}

export async function removePath(targetPath) {
  await rm(targetPath, { recursive: true, force: true });
}

export function slugifySkillName(name) {
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function assertSafePathSegment(value, label = 'Path segment') {
  if (typeof value !== 'string'
    || !value
    || value === '.'
    || value === '..'
    || RESERVED_OBJECT_KEYS.has(value)
    || value.includes('\0')
    || path.posix.basename(value) !== value
    || path.win32.basename(value) !== value) {
    throw new Error(`${label} must be one non-empty path segment`);
  }
  return value;
}

export async function readSkillName(skillDir) {
  const raw = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8');
  const frontmatter = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  if (frontmatter) {
    const nameLine = frontmatter[1].split(/\r?\n/).find((line) => /^name\s*:/i.test(line));
    if (nameLine) {
      const [, value] = nameLine.split(/:(.*)/s);
      const slug = slugifySkillName(value?.trim().replace(/^['"]|['"]$/g, '') ?? '');
      if (slug) return slug;
    }
  }
  const folder = path.basename(skillDir);
  const slug = slugifySkillName(folder);
  if (slug) return slug;
  // Git on macOS commits decomposed names composed, so other devices would see a different skill name.
  if (folder !== folder.normalize('NFC')) {
    throw Object.assign(
      new Error(`Skill folder ${skillDir} has a decomposed Unicode name, which Git may spell differently on other devices. Rename the folder or add an ASCII name to its SKILL.md.`),
      { code: 'SKILLSYNC_DECOMPOSED_NAME' },
    );
  }
  return folder;
}

async function walk(dirPath, root, files) {
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === '.DS_Store') continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await walk(fullPath, root, files);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      files.push(path.relative(root, fullPath));
    }
  }
}

export async function hashDirectory(dirPath, { exclude = [], includeExecutableBits = false, legacy = false } = {}) {
  const hash = createHash('sha256');
  const excluded = new Set(exclude.map((relativePath) => relativePath.split(path.sep).join(path.posix.sep)));
  const files = [];
  await walk(dirPath, dirPath, files);
  for (const relativePath of files.sort()) {
    if (excluded.has(relativePath.split(path.sep).join(path.posix.sep))) continue;
    const filePath = path.join(dirPath, relativePath);
    hash.update(relativePath);
    hash.update('\0');
    // A link to a directory or a missing path has no file content to hash; hash where it points instead.
    let info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      info = await stat(filePath).catch(() => null);
      if (!info?.isFile()) {
        hash.update(`symlink\0${await readlink(filePath)}\0`);
        continue;
      }
    }
    if (includeExecutableBits) hash.update(`${info.mode & 0o111}\0`);
    if (info.size > 1024 * 1024) {
      const file = await open(filePath, 'r');
      try {
        if (!legacy) hash.update(`${info.size}\0`);
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let length = 0;
        // Stop after an excess chunk even if another process keeps appending.
        while (length <= info.size) {
          const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          hash.update(buffer.subarray(0, bytesRead));
          length += bytesRead;
        }
        if (length !== info.size) throw new Error(`File changed while hashing: ${filePath}`);
      } finally {
        await file.close();
      }
    } else {
      const content = await readFile(filePath);
      if (!legacy) hash.update(`${content.length}\0`);
      hash.update(content);
    }
    hash.update('\0');
  }
  return `${includeExecutableBits ? 'sha256-exec' : 'sha256'}${legacy ? '' : '-v2'}:${hash.digest('hex')}`;
}
