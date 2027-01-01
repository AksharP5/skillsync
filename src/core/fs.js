import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync, statSync } from 'node:fs';
import { chmod, cp, link, lstat, mkdir, open, readFile, readlink, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

import { readUnlessUnchanged, recall } from './content-cache.js';

const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function expandHome(value) {
  if (!value) return value;
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2));
  return value;
}

// The XDG Base Directory spec says to ignore a relative XDG_CONFIG_HOME.
export function xdgConfigHome(env = process.env) {
  const value = env.XDG_CONFIG_HOME;
  return value && path.isAbsolute(value) ? value : null;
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
    if (error instanceof SyntaxError) error.message = `${filePath} is damaged: ${error.message}`;
    throw error;
  }
}

export async function pathInfo(filePath, options) {
  return lstat(filePath, options).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

/** `flush: false` is for notes that the next sync replaces. A power cut can leave them empty. */
export async function writeAtomic(filePath, content, { private: privateFile = false, exclusive = false, mode, flush = true } = {}) {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true, mode: privateFile ? 0o700 : 0o777 });
  if (privateFile) await chmod(directory, 0o700);
  const temporary = path.join(directory, `.skillsync-${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: privateFile ? 0o600 : mode ?? 0o666, flush });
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

export async function writePrivateJson(filePath, value, { flush } = {}) {
  await writeAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, { private: true, flush });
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

function frontmatterOf(text) {
  // Search once for the closing fence, even after thousands of blank lines.
  const start = text.match(/^---\s*\n/)?.[0].length;
  if (!start) return null;
  const end = text.indexOf('\n---', start);
  return end < 0 ? null : text.slice(start, end);
}

async function readFrontmatter(filePath, size) {
  const prefixBytes = 8192;
  if (size > prefixBytes) {
    const buffer = Buffer.allocUnsafe(prefixBytes);
    const fd = openSync(filePath, 'r');
    try {
      const length = readSync(fd, buffer);
      const prefix = buffer.toString('utf8', 0, length);
      if (length >= 3 && !prefix.startsWith('---')) return null;
      const header = frontmatterOf(prefix);
      if (header !== null) return header;
    } finally {
      closeSync(fd);
    }
  }
  // A longer header, including a UTF-8 character split at the boundary, needs a full read.
  return frontmatterOf(await readFileForScan(filePath, size, 'utf8'));
}

export async function readSkillName(skillDir, size = Infinity) {
  const frontmatter = await readFrontmatter(path.join(skillDir, 'SKILL.md'), size);
  if (frontmatter) {
    const nameLine = frontmatter.split(/\r?\n/).find((line) => /^name\s*:/i.test(line));
    if (nameLine) {
      const [, value] = nameLine.split(/:(.*)/s);
      const slug = slugifySkillName(value?.trim().replace(/^['"]|['"]$/g, '') ?? '');
      if (slug) return slug;
    }
  }
  const folder = path.basename(skillDir);
  return slugifySkillName(folder) || folder;
}

function listFiles(dirPath, prefix = '', files = []) {
  // Synchronous metadata calls avoid a thread pool round trip for every file in a large vault.
  for (const entry of readdirSync(dirPath + path.sep + prefix, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === '.DS_Store') continue;
    const relativePath = prefix + entry.name;
    if (entry.isDirectory()) listFiles(dirPath, relativePath + path.sep, files);
    else if (entry.isFile() || entry.isSymbolicLink()) files.push(relativePath);
  }
  return files;
}

function statContent(filePath) {
  const link = lstatSync(filePath, { bigint: true });
  if (!link.isSymbolicLink()) return { info: link };
  try {
    return { link, info: statSync(filePath, { bigint: true }) };
  } catch {
    return { link, info: null };
  }
}

/** Identifies a folder that SkillSync copied into an agent's skill folder. */
export const OWNERSHIP_MARKER = '.skillsync-owned.json';

// For small files, handing each open, stat, read and close to the thread pool costs more than the read.
export async function readFileForScan(filePath, size, encoding) {
  return size <= 64 * 1024 ? readFileSync(filePath, encoding) : readFile(filePath, encoding);
}

/**
 * `inspected` holds a [relative path, BigInt stats] pair, sorted by path, for every regular file a
 * check of this folder just found, and the `expected` hash. The folder is not listed again when remembered contents confirm that hash.
 * Its optional inspectContent callback sees only files actually read into a buffer to calculate a new hash.
 */
export async function hashDirectory(dirPath, {
  exclude = [], includeExecutableBits = false, legacy = false, fresh = false, inspected,
} = {}) {
  const excluded = new Set(exclude.map((relativePath) => relativePath.split(path.sep).join(path.posix.sep)));
  const algorithm = `${includeExecutableBits ? 'sha256-exec' : 'sha256'}${legacy ? '' : '-v2'}`;
  if (inspected) {
    const stats = inspected.files.filter(([name]) => !excluded.has(name) && path.posix.basename(name) !== '.DS_Store');
    const digest = recall(algorithm, dirPath, stats);
    if (digest !== undefined && `${algorithm}:${digest}` === inspected.expected) return inspected.expected;
  }
  const files = listFiles(dirPath).sort()
    .filter((relativePath) => !excluded.has(relativePath.split(path.sep).join(path.posix.sep)))
    .map((relativePath) => ({ relativePath, ...statContent(dirPath + path.sep + relativePath) }));
  const stats = files.flatMap(({ relativePath, link, info }) => (
    link ? [[relativePath, link], [relativePath, info]] : [[relativePath, info]]
  ));
  const digest = await readUnlessUnchanged(algorithm, dirPath, stats, () => (
    hashFiles(dirPath, files, { includeExecutableBits, legacy, inspectContent: inspected?.inspectContent })
  ), { fresh });
  return `${algorithm}:${digest}`;
}

async function hashFiles(dirPath, files, { includeExecutableBits, legacy, inspectContent }) {
  const hash = createHash('sha256');
  for (const { relativePath, link, info } of files) {
    const filePath = path.join(dirPath, relativePath);
    hash.update(relativePath);
    hash.update('\0');
    // A link to a directory or a missing path has no file content to hash; hash where it points instead.
    // SkillSync never writes links into a managed copy, so there every link is a local change.
    if (!info?.isFile() || (includeExecutableBits && link)) {
      hash.update(`symlink\0${await readlink(filePath)}\0`);
      continue;
    }
    if (includeExecutableBits) hash.update(`${Number(info.mode) & 0o111}\0`);
    const size = Number(info.size);
    if (size > 1024 * 1024) {
      const file = await open(filePath, 'r');
      try {
        if (!legacy) hash.update(`${size}\0`);
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let length = 0;
        // Stop after an excess chunk even if another process keeps appending.
        while (length <= size) {
          const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          hash.update(buffer.subarray(0, bytesRead));
          length += bytesRead;
        }
        if (length !== size) throw new Error(`File changed while hashing: ${filePath}`);
      } finally {
        await file.close();
      }
    } else {
      const content = await readFileForScan(filePath, size);
      inspectContent?.(filePath, content);
      if (!legacy) hash.update(`${content.length}\0`);
      hash.update(content);
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}
