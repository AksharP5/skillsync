import { readJson, writePrivateJson } from './fs.js';
import { gitPrivatePath } from './git.js';

const healthPath = (vaultPath) => gitPrivatePath(vaultPath, 'last-sync.json');

/** The last completed sync here, and since when later ones have failed. Null before the first. */
export async function readSyncHealth(vaultPath) {
  const file = await healthPath(vaultPath);
  if (!file) return null;
  const health = await readJson(file, null).catch(() => null);
  return Number.isFinite(Date.parse(health?.synced_at ?? health?.failing_since)) ? health : null;
}

/** Remembers a sync's outcome so `status` can report failures that only the background service saw. */
export async function recordSyncHealth(vaultPath, { error, blockedPaths = [] }) {
  // Losing this note must not turn a finished sync into a failure or hide the real error.
  try {
    const file = await healthPath(vaultPath);
    if (!file) return;
    const now = new Date().toISOString();
    if (!error) {
      await writePrivateJson(file, { version: 1, synced_at: now, blocked_paths: blockedPaths }, { flush: false });
      return;
    }
    const previous = await readSyncHealth(vaultPath);
    await writePrivateJson(file, {
      version: 1,
      synced_at: previous?.synced_at ?? null,
      failing_since: previous?.failing_since ?? now,
      error: error.message,
      blocked_paths: previous?.blocked_paths ?? [],
    }, { flush: false });
  } catch {
    // The next sync writes it again.
  }
}
