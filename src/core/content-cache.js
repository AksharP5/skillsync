import { AsyncLocalStorage } from 'node:async_hooks';
import { hash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { readJson, writePrivateJson } from './fs.js';

// Linux can take about 35 seconds to update the change time of a file written through a memory map.
const SETTLED_MS = 60_000;

const activeCache = new AsyncLocalStorage();

// Another release may check or hash the same bytes differently.
export async function releaseVersion() {
  return JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')).version;
}

/**
 * Remembers results derived from file contents in `cachePath`, so unchanged files are not read again
 * by this operation or a later one. Losing the file only costs another read.
 */
export async function withContentCache(cachePath, operation) {
  if (!cachePath || activeCache.getStore()) return operation();
  const version = await releaseVersion();
  const entries = await readJson(cachePath)
    .then((stored) => new Map(stored.version === version ? stored.entries : []))
    .catch(() => new Map());
  const cache = { entries, changed: false };
  try {
    return await activeCache.run(cache, operation);
  } finally {
    if (cache.changed) {
      const present = [...entries].filter(([key]) => isPresent(key.slice(key.indexOf(':') + 1)));
      await writePrivateJson(cachePath, { version, entries: present }).catch(() => {});
    }
  }
}

function isPresent(source) {
  try {
    lstatSync(source);
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes the rest of this operation read every file again. Call it before publishing, replacing or
 * deleting anything, so a remembered result can only decide that there is nothing to do.
 */
export function forgetContent() {
  const cache = activeCache.getStore();
  if (!cache?.entries.size) return;
  cache.entries.clear();
  cache.changed = true;
}

/**
 * Returns `read()`, or its remembered result while `source` still has the same file names and stats.
 * `stats` holds a [name, BigInt stats] pair for everything the result depends on, null when missing.
 * Like Git's index, this trusts file identity, size and change time. Take the stats before calling:
 * any write after the read starts then gets a later change time than the recorded one.
 */
export async function readUnlessUnchanged(kind, source, stats, read) {
  const cache = activeCache.getStore();
  if (!cache) return read();
  const key = `${kind}:${source}`;
  const signature = signatureOf(stats);
  const cached = cache.entries.get(key);
  if (cached?.signature === signature) return cached.value;
  // A file changed this recently could change again before its change time does.
  const settled = Date.now() - SETTLED_MS;
  const value = await read();
  if (stats.every(([, info]) => !info || Number(info.ctimeMs) < settled)) {
    cache.entries.set(key, { signature, value });
    cache.changed = true;
  }
  return value;
}

function signatureOf(stats) {
  return hash('sha256', stats.map(([name, info]) => (info
    ? `${name}\0${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}\0`
    : `${name}\0missing\0`)).join(''), 'base64');
}
