import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { ensureDir, pathInfo, readJson, removePath, writePrivateJson } from './fs.js';

const processToken = randomUUID();
// Linux exposes a boot ID and a process start time for identifying reused PIDs.
const bootId = await readFile('/proc/sys/kernel/random/boot_id', 'utf8').then((id) => id.trim(), () => null);

async function processStartTicks(pid) {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null);
  // Fields after the last parenthesis start with field 3, the process state.
  return stat?.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
}

const startTicks = bootId ? await processStartTicks(process.pid) : null;

function processIsRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// A crashed owner's PID can belong to another process after a reboot, or to this one after a restart.
async function ownerIsRunning(owner) {
  if (!processIsRunning(owner?.pid)) return false;
  if (bootId && owner.boot_id && owner.boot_id !== bootId) return false;
  if (owner.pid === process.pid && Number.isFinite(owner.time_origin)) {
    return owner.time_origin === performance.timeOrigin;
  }
  if (bootId && owner.start_ticks) {
    const start = await processStartTicks(owner.pid);
    if (start && start !== owner.start_ticks) return false;
  }
  return owner.pid !== process.pid || !owner.process || owner.process === processToken;
}

const busy = (message, owner) => Object.assign(new Error(message), { code: 'SKILLSYNC_LEASE_BUSY', owner });

let patience = { waitMs: 0 };

/** Makes this process wait for leases that another process holds, instead of failing at once. */
export function waitForLeases({ waitMs, onWait }) {
  patience = { waitMs, onWait };
}

export async function acquireDirectoryLease(root, { label = 'apply', wait = true, waitMs = patience.waitMs, ...options } = {}) {
  const started = Date.now();
  let announced = false;
  while (true) {
    try {
      return await tryDirectoryLease(root, { label, ...options });
    } catch (error) {
      const waited = Date.now() - started;
      // Waiting for this process would never end.
      if (error.code !== 'SKILLSYNC_LEASE_BUSY' || !wait || waited >= waitMs || error.owner?.pid === process.pid) throw error;
      if (!announced && waited >= 1000) {
        patience.onWait?.(label);
        announced = true;
      }
    }
    await sleep(200);
  }
}

async function tryDirectoryLease(root, { label, lockName = 'lock', recover }) {
  await ensureDir(root);
  const lockPath = path.join(root, lockName);
  const id = randomUUID();
  const ownerName = `owner-${id}.json`;
  const pendingPath = path.join(root, `.lock-${id}`);
  let staged = false;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const entries = await readdir(lockPath).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      const previousOwner = entries?.find((name) => name === 'owner.json'
        || /^owner-[\da-f-]+\.json$/.test(name));
      if (entries) {
        const owner = previousOwner
          ? await readJson(path.join(lockPath, previousOwner), null).catch((error) => {
            if (error instanceof SyntaxError) return null;
            throw error;
          })
          : null;
        if (await ownerIsRunning(owner)) {
          throw busy(`Another SkillSync ${label} is already running`, owner);
        }
        const lockInfo = await pathInfo(lockPath);
        if (!owner && lockInfo && Date.now() - lockInfo.mtimeMs < 60_000) {
          throw busy(`Another SkillSync ${label} is already starting`);
        }
      }

      // Waiting for a live writer should not create temporary files on every retry.
      if (!staged) {
        await mkdir(pendingPath, { mode: 0o700 });
        staged = true;
        await writePrivateJson(path.join(pendingPath, ownerName), {
          version: 1,
          pid: process.pid,
          process: processToken,
          time_origin: performance.timeOrigin,
          ...(bootId ? { boot_id: bootId } : {}),
          ...(startTicks ? { start_ticks: startTicks } : {}),
          started_at: new Date().toISOString(),
        }, { flush: false });
      }
      if (entries) await releaseLock(lockPath, previousOwner);
      try {
        // Publish a populated directory so a delayed rmdir cannot remove a new lease.
        await rename(pendingPath, lockPath);
        staged = false;
      } catch (error) {
        if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) continue;
        throw error;
      }
      try {
        await recover?.();
        return () => releaseLock(lockPath, ownerName);
      } catch (error) {
        await releaseLock(lockPath, ownerName);
        throw error;
      }
    }
    throw busy(`Could not acquire the SkillSync ${label} lock: ${lockPath}`);
  } finally {
    if (staged) await removePath(pendingPath);
  }
}

export async function withDirectoryLease(root, options, operation) {
  const release = await acquireDirectoryLease(root, options);
  try {
    return await operation();
  } finally {
    await release();
  }
}

async function releaseLock(lockPath, ownerName) {
  if (ownerName) {
    try {
      // Only one reclaimer can unlink this lease; new leases have different names.
      await unlink(path.join(lockPath, ownerName));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
  await rmdir(lockPath).catch((error) => {
    // A new populated lease may have replaced the directory after the unlink.
    if (!['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
  });
}
