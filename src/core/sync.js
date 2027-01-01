import { isUtf8 } from 'node:buffer';
import { lstatSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  applyLinks,
  autoImportNewLocalSkills,
  markDeviceApplied,
  migrateLegacyLocalPathState,
  referencedSkillNames,
  scanTargets,
  sweepUnusedSkills,
  withoutLateSkills,
} from './device.js';
import { checkVault, checkVaultForPush } from './check.js';
import { forgetContent } from './content-cache.js';
import { assertDeviceState, mergeDesiredStates } from './device-assignments.js';
import { assertSafePathSegment, pathInfo, readJson, writeJson, writePrivateJson } from './fs.js';
import {
  assertGitWorktreeRoot,
  assertNoMergedPaths,
  commitAllIfChanged,
  finishInterruptedPull,
  git,
  gitPrivatePath,
  hasLocalCommitsToPush,
  isGitRepo,
  pullRebase,
  readInventoryRevision,
  restoreUpstreamPaths,
  upstreamCommit,
  savedConflicts,
  recoverPendingMatrixAssignments,
  removeDeadLocks,
  pushWithPullRebaseRetry,
  withGitPathCache,
  withVaultContentCache,
  withVaultReferences,
} from './git.js';
import {
  applyGlobalInstructions,
  reconcileGlobalInstructionProviders,
  restoreReferencedSweptInstructionProfiles,
} from './instructions.js';
import { withDirectoryLease } from './lease.js';
import { inspectSlowPlugins, syncPlugins, updatePlugins } from './plugins.js';
import {
  REGISTRY_FILE, ensureVault, mergeRegistryConflict, readSweptSkills, recordStoredHashesOfNewSkills, registryForSync,
} from './registry.js';
import { recordSyncHealth } from './sync-health.js';

function parseRemnantRecovery(value) {
  const object = (entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry);
  if (!object(value)
    || !(value.previous_head === null || (typeof value.previous_head === 'string'
      && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.previous_head)))
    || !Array.isArray(value.pending) || !Array.isArray(value.candidates)) {
    throw new Error('Invalid remote deletion recovery state');
  }
  for (const entries of [value.candidates, value.pending]) {
    const byName = new Map();
    for (const entry of entries) {
      if (!object(entry) || ['dev', 'ino', 'observed_birthtime'].some((key) => (
        typeof entry[key] !== 'string' || !/^[0-9]+$/.test(entry[key])
      )) || !(entry.birthtime === null
        || (typeof entry.birthtime === 'string' && /^[0-9]+$/.test(entry.birthtime)))) {
        throw new Error('Invalid remote deletion recovery identity');
      }
      assertSafePathSegment(entry.name, 'Recovery skill name');
      const previous = byName.get(entry.name);
      // Older checkpoints can list the same candidate twice after lossy filename decoding.
      if (previous && (entries === value.pending || !isDeepStrictEqual(previous, entry))) {
        throw new Error('Duplicate remote deletion recovery skill');
      }
      byName.set(entry.name, entry);
    }
  }
  return value;
}

function directoryBirthtime(info) {
  // Some filesystems report zero; libuv's Linux stat fallback reports changing ctime.
  return info.birthtimeNs === 0n || info.birthtimeNs === info.ctimeNs
    ? null : String(info.birthtimeNs);
}

function directoryIdentity(name, info) {
  return {
    name, dev: String(info.dev), ino: String(info.ino),
    birthtime: directoryBirthtime(info), observed_birthtime: String(info.birthtimeNs),
  };
}

function sameDirectory(info, entry, { resuming = false } = {}) {
  if (!info?.isDirectory() || String(info.dev) !== entry.dev || String(info.ino) !== entry.ino) return false;
  const birthtime = directoryBirthtime(info);
  if (entry.birthtime !== null && String(info.birthtimeNs) === entry.birthtime) return true;
  if (entry.birthtime !== null && birthtime !== null) return false;
  if (!resuming) return entry.birthtime === null;
  // An unchanged birthtime across Git's directory mutation establishes that it is stable.
  if (entry.birthtime === null && birthtime !== null && birthtime === entry.observed_birthtime) return true;
  throw new Error(`Cannot safely resume remote deletion recovery for skills/${entry.name}: `
    + 'filesystem creation time is unavailable. Move this folder outside the vault to preserve '
    + 'its contents, then run sync again. Recovery state has been retained.');
}

async function remnantCandidates(vaultPath) {
  const root = path.join(vaultPath, 'skills');
  if (!(await pathInfo(root))?.isDirectory()) return [];
  const candidates = [];
  for (const entry of await readdir(root, { withFileTypes: true, encoding: 'buffer' })) {
    if (!entry.isDirectory() || !isUtf8(entry.name)) continue;
    const name = entry.name.toString();
    try {
      assertSafePathSegment(name, 'Skill name');
    } catch {
      // Vault validation handles invalid names. They are ineligible for deferred recovery.
      continue;
    }
    const info = lstatSync(path.join(root, name), { bigint: true, throwIfNoEntry: false });
    if (!info?.isDirectory()) continue;
    candidates.push(directoryIdentity(name, info));
  }
  return candidates;
}

// The trailing slash lists only immediate children. Read them on the first lookup in each phase.
function skillLookup(vaultPath, revision) {
  let entries;
  return async (name) => {
    entries ??= new Set(await gitPaths(vaultPath, ['ls-tree', '--name-only', '-z', revision, '--', 'skills/']));
    return entries.has(`skills/${name}`);
  };
}

// A failed checkout may have written SKILL.md before failing on an attachment.
// Only expose complete folders, so a retry cannot confuse a partial restore with a local edit.
async function restoreSkillFolders(vaultPath, names) {
  const root = path.join(vaultPath, 'skills');
  await mkdir(root, { recursive: true });
  const info = await lstat(root);
  if (!info.isDirectory()) throw new Error(`Expected a real directory at ${root}`);
  function vacantDestination(name) {
    const destination = path.join(root, name);
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      throw new Error(`Cannot restore ${name}. Move ${destination} aside and retry sync.`);
    }
    return destination;
  }
  // Reject occupied folders before checkout updates the index, then check again before each move.
  for (const name of names) vacantDestination(name);
  const privateRoot = await gitPrivatePath(vaultPath, 'sync');
  const separateFilesystem = (await lstat(privateRoot)).dev !== info.dev;
  // A leftover staging directory inside skills/ would itself look like a broken skill.
  const stage = await mkdtemp(separateFilesystem
    ? path.join(vaultPath, '.skillsync-restore-')
    : path.join(privateRoot, 'restore-'));
  try {
    if (separateFilesystem) await writeFile(path.join(stage, '.gitignore'), '*\n');
    await restoreUpstreamPaths(vaultPath, names.map((name) => `skills/${name}`), stage);
    for (const name of names) {
      await rename(path.join(stage, 'skills', name), vacantDestination(name));
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function remnantInfo(vaultPath, name, trackedUpstream) {
  const skillPath = path.join(vaultPath, 'skills', name);
  const info = lstatSync(skillPath, { bigint: true, throwIfNoEntry: false });
  if (!info?.isDirectory() || await pathInfo(path.join(skillPath, 'SKILL.md'))) return null;
  // Files the remote still has are not remnants. Files this device committed before it saw the deletion are.
  return await trackedUpstream(name) ? null : info;
}

// Git paths are bytes. Decoding an invalid name could select a different local folder containing U+FFFD.
async function gitPaths(vaultPath, args) {
  const chunks = [];
  await git(['--literal-pathspecs', ...args], vaultPath, { onStdout: (chunk) => chunks.push(chunk) });
  return utf8GitPaths(Buffer.concat(chunks));
}

function* utf8GitPaths(bytes) {
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(0, start);
    if (end === -1) throw new Error('Incomplete Git path during remote deletion recovery');
    const file = bytes.subarray(start, end);
    if (isUtf8(file)) yield file.toString();
    start = end + 1;
  }
}

async function deletedSkillMarkers(vaultPath, base, revision) {
  const files = await gitPaths(vaultPath, [
    'diff', '--no-renames', '--diff-filter=D', '--name-only', '-z', base, revision, '--', 'skills/',
  ]);
  const names = new Set();
  for (const file of files) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(file);
    if (match) names.add(match[1]);
  }
  return names;
}

async function pendingRemoteDeletionRemnants(vaultPath, recovery, { resuming = false } = {}) {
  const previous = recovery.previous_head;
  const upstream = previous ? await upstreamCommit(vaultPath) : '@{u}';
  const pending = new Map();
  const trackedUpstream = skillLookup(vaultPath, upstream);
  for (const entry of recovery.pending) {
    const info = await remnantInfo(vaultPath, entry.name, trackedUpstream);
    if (!sameDirectory(info, entry, { resuming })) continue;
    pending.set(entry.name, {
      ...directoryIdentity(entry.name, info), birthtime: entry.birthtime ?? directoryBirthtime(info),
    });
  }
  if (!previous || upstream === previous) return [...pending.values()];

  // If both sides deleted the marker, a new directory at the old name belongs to the user.
  const base = (await git(['merge-base', previous, upstream], vaultPath)).stdout.trim();
  const deleted = await deletedSkillMarkers(vaultPath, base, upstream);
  if (!deleted.size || !(await pathInfo(path.join(vaultPath, 'skills')))?.isDirectory()) return [...pending.values()];
  if (previous !== base) {
    for (const name of await deletedSkillMarkers(vaultPath, base, previous)) deleted.delete(name);
  }
  const candidates = new Map(recovery.candidates.map((entry) => [entry.name, entry]));
  const trackedLocally = skillLookup(vaultPath, 'HEAD');
  for (const name of deleted) {
    const candidate = candidates.get(name);
    if (!candidate) continue;
    const info = await remnantInfo(vaultPath, name, trackedUpstream);
    if (!info) continue;
    if (await trackedLocally(name)) {
      // Rebasing this device's commits recreated the folder, so its identity is new.
      pending.set(name, directoryIdentity(name, info));
    } else if (sameDirectory(info, candidate, { resuming })) {
      pending.set(name, { ...directoryIdentity(name, info), birthtime: candidate.birthtime ?? directoryBirthtime(info) });
    }
  }
  return [...pending.values()];
}

async function preserveRemoteDeletionRemnants(vaultPath, pending) {
  if (!pending.length || !(await pathInfo(path.join(vaultPath, 'skills')))?.isDirectory()) return;
  const backupRoot = await gitPrivatePath(vaultPath, 'deleted-skills');
  const trackedUpstream = skillLookup(vaultPath, '@{u}');
  for (const entry of pending) {
    const info = await remnantInfo(vaultPath, entry.name, trackedUpstream);
    // Completed backups must not claim a newly created directory at the old name.
    if (!sameDirectory(info, entry)) continue;
    const skillPath = path.join(vaultPath, 'skills', entry.name);
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    const backup = await mkdtemp(path.join(backupRoot, 'skill-'));
    const destination = path.join(backup, entry.name);
    try {
      await rename(skillPath, destination);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      await cp(skillPath, destination, { recursive: true, verbatimSymlinks: true });
      await rm(skillPath, { recursive: true });
    }
  }
}

const ASSIGNMENTS_FILE = /^devices\/([^/]+)\.json$/;

const REPORT_FILE = /^(?:state|plugins\/state|plugins\/claude\/state)\/([^/]+)\.json$/;

// Each device writes only its own report, and writes it again on every sync.
function keepOwnersReport(vaultPath, file, deviceId) {
  const side = REPORT_FILE.exec(file)[1] === deviceId ? '--theirs' : '--ours';
  return git(['--literal-pathspecs', 'checkout', '--quiet', side, '--', file], vaultPath).then(() => true, () => false);
}

// Any device can change any device's assignments, so two of them can change the same file.
async function mergeAssignmentsConflict(vaultPath, file) {
  const { stdout } = await git(['--literal-pathspecs', 'ls-files', '--unmerged', '-z', '--', file], vaultPath);
  const stages = stdout.split('\0').filter(Boolean).map((entry) => Number(entry.split('\t')[0].split(' ')[2]));
  if (!stages.includes(2) || !stages.includes(3)) return false;
  const states = await Promise.all([1, 2, 3].map(async (stage) => {
    if (!stages.includes(stage)) return null;
    const { stdout: text } = await git(['show', `:${stage}:${file}`], vaultPath);
    const state = JSON.parse(text);
    assertDeviceState(state);
    return state;
  }));
  return mergeDesiredStates(...states, ASSIGNMENTS_FILE.exec(file)[1]);
}

const PLUGIN_RESULTS = [['plugins', 'codex'], ['claudePlugins', 'claude']];

// A sync that rebases reconciles twice; keep what each pass reported.
function mergePluginResults(previous, next) {
  if (!previous || !next) return next ?? previous;
  return {
    ...next,
    errors: [...new Set([...previous.errors || [], ...next.errors || []])],
    errorsChanged: Boolean(previous.errorsChanged || next.errorsChanged),
    needsListing: Boolean(previous.needsListing || next.needsListing),
  };
}

/**
 * `retryFailedPlugins` retries installs that failed before, for a sync a person asked for.
 * `relistPlugins` asks the agents what is installed instead of trusting an earlier listing.
 * `skipBlockedPaths` syncs around occupied paths and edited copies and returns the reasons in `blockedPaths`.
 * `waitForSyncMs` overrides the wait for the outer sync lock only.
 * `updatePlugins` runs the daily plugin update after the apply lock is released.
 * `pluginCommands` replaces `commandAvailable` and `runCommand` for the agent CLIs in tests.
 */
export function syncVault({ updatePlugins: runPluginUpdates = false, waitForSyncMs, ...options } = {}) {
  return withGitPathCache(async () => {
    if (await isGitRepo(options.vaultPath)) await assertGitWorktreeRoot(options.vaultPath);
    // Only the service refreshes a slow listing, once its sync is done.
    const listPluginsAfter = runPluginUpdates && !options.retryFailedPlugins;
    // Partial syncs, such as a refresh inside another command, say nothing about the device's health.
    const complete = options.deviceId && options.pull !== false && options.pushChanges !== false;
    const syncOnce = async () => {
      try {
        const attempt = () => withVaultContentCache(options.vaultPath, () => sync({ ...options, listPluginsAfter }));
        const result = await attempt().catch(async (error) => {
          // Sync rebuilds the registry first, so a skill changed while it ran. Start over to include that change.
          if (error.registryStale) return attempt();
          // The sync's own failure says more than a failed lock check would.
          const removedLocks = await removeDeadLocks(options.vaultPath).catch(() => []);
          if (!removedLocks.length) throw error;
          return { ...await attempt(), removedLocks };
        });
        if (complete) await recordSyncHealth(options.vaultPath, result);
        return result;
      } catch (error) {
        if (complete && error.code !== 'SKILLSYNC_LEASE_BUSY') await recordSyncHealth(options.vaultPath, { error });
        throw error;
      }
    };
    const syncRoot = await gitPrivatePath(options.vaultPath, 'sync');
    const result = syncRoot
      ? await withDirectoryLease(syncRoot, { label: 'sync', waitMs: waitForSyncMs }, syncOnce)
      : await syncOnce();
    // Agent updates can take minutes. The Git and projection work is already complete.
    if (runPluginUpdates && options.deviceId) {
      for (const [key, agent] of PLUGIN_RESULTS) {
        if (result[key]?.needsListing && listPluginsAfter) {
          // The next sync reports a listing that still fails.
          await inspectSlowPlugins({ vaultPath: options.vaultPath, agent, ...options.pluginCommands }).catch(() => {});
        }
        const update = await updatePlugins({
          vaultPath: options.vaultPath, agent, targets: result[key]?.updateTargets,
          runCommand: options.pluginCommands?.runCommand,
        });
        if (update) result[key] = mergePluginResults(result[key], { ...result[key], ...update });
      }
    }
    return result;
  });
}

async function sync({
  vaultPath,
  deviceId,
  pushChanges = true,
  pull = true,
  discardLocalChanges = false,
  replaceUnmanagedPaths = [],
  skipBlockedPaths = false,
  requiredSkills = [],
  retryFailedPlugins = false,
  relistPlugins = false,
  listPluginsAfter = false,
  pluginCommands = {},
} = {}) {
  const resolvable = (file) => file === REGISTRY_FILE || ASSIGNMENTS_FILE.test(file) || REPORT_FILE.test(file);
  async function resolveConflicts(paths, checkout = vaultPath) {
    if (!paths.every(resolvable)) return false;
    const assignments = new Map();
    for (const file of paths) {
      if (!ASSIGNMENTS_FILE.test(file)) continue;
      const merged = await mergeAssignmentsConflict(checkout, file);
      if (!merged) return false;
      assignments.set(file, merged);
    }
    for (const file of paths) {
      if (REPORT_FILE.test(file) && !await keepOwnersReport(checkout, file, deviceId)) return false;
    }
    for (const [file, merged] of assignments) await writeJson(path.join(checkout, file), merged);
    // The registry is generated from skill folders, so concurrent additions can be merged by rebuilding it.
    if (paths.includes(REGISTRY_FILE)) await mergeRegistryConflict(checkout);
    return true;
  }
  await finishInterruptedPull(vaultPath, resolveConflicts);
  if (await isGitRepo(vaultPath)) await assertNoMergedPaths(vaultPath);
  await recoverPendingMatrixAssignments(vaultPath);
  if (deviceId) {
    await migrateLegacyLocalPathState({ vaultPath, deviceId });
  }
  const recoveryPath = await gitPrivatePath(vaultPath, 'remnant-recovery.json');
  let recovery = recoveryPath ? await readJson(recoveryPath).then(parseRemnantRecovery).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  }) : null;
  async function beforePull(previousHead) {
    // Freeze unfinished work before another pull can change its deletion evidence.
    const pending = recovery ? await pendingRemoteDeletionRemnants(vaultPath, recovery, { resuming: true }) : [];
    // A failed post-pull state write must not authorize a replacement directory on retry.
    const candidates = previousHead ? await remnantCandidates(vaultPath) : [];
    const next = { previous_head: previousHead, candidates, pending };
    await writePrivateJson(recoveryPath, next);
    recovery = next;
  }
  async function afterPull() {
    const pending = await pendingRemoteDeletionRemnants(vaultPath, recovery);
    const next = { previous_head: null, candidates: [], pending };
    // Freeze even an empty list so failed cleanup cannot revive old deletion evidence.
    await writePrivateJson(recoveryPath, next);
    recovery = next;
    await preserveRemoteDeletionRemnants(vaultPath, pending);
    await rm(recoveryPath, { force: true });
    recovery = null;
  }
  // Record cleanup intent before deleting any files, including when a later deletion fails.
  const sweptPath = await gitPrivatePath(vaultPath, 'swept-skills.json');
  // A device may assign or report a swept skill before the deletion is pushed; the
  // rebase cannot see that, so bring the skill back from the remote.
  async function restoreReferencedSweptSkills() {
    if (!sweptPath || !await pathInfo(sweptPath)) return;
    await withVaultReferences(vaultPath, async () => {
      const swept = await readSweptSkills(sweptPath);
      if (!swept.length) return;
      const referenced = await referencedSkillNames(vaultPath);
      const trackedUpstream = skillLookup(vaultPath, '@{u}');
      const pending = [];
      const restore = [];
      for (const name of swept) {
        if (!referenced.has(name)) {
          pending.push(name);
          continue;
        }
        const skillPath = path.join(vaultPath, 'skills', name);
        if (await pathInfo(path.join(skillPath, 'SKILL.md'))) continue;
        if (await trackedUpstream(name)) restore.push(name);
      }
      if (restore.length) {
        await restoreSkillFolders(vaultPath, restore);
        result.restoredSkills.push(...restore);
      }
      await writePrivateJson(sweptPath, pending);
    });
  }
  const result = {
    autoImported: [],
    blockedPaths: [],
    brokenLinks: [],
    removedLocks: [],
    restoredSkills: [],
    undeleted: [],
    autoImportConflicts: [],
    instructionProviderConflicts: [],
    instructionProviderBackups: [],
    plugins: null,
    claudePlugins: null,
    projectionOperations: [],
    prunedInstructionProfiles: [],
    prunedSkills: [],
  };
  async function restoreSweptItems() {
    await restoreReferencedSweptSkills();
    const restored = await restoreReferencedSweptInstructionProfiles({ vaultPath });
    result.prunedInstructionProfiles = result.prunedInstructionProfiles.filter((profile) => !restored.includes(profile));
  }
  async function pullChanges() {
    result.undeleted.push(...await pullRebase(vaultPath, { beforePull, resolvable, resolveConflicts }));
    await afterPull();
    await restoreSweptItems();
  }
  if (pull && await isGitRepo(vaultPath)) {
    await pullChanges();
  } else if (pushChanges && sweptPath) {
    // A previous pull may have incorporated assignments but stopped before restoring their files.
    // A --no-pull retry can push immediately, without a rejected push to trigger recovery.
    await restoreSweptItems();
  }
  let pluginsReconciled = false;
  async function reconcileLocalState() {
    await ensureVault(vaultPath);
    await registryForSync(vaultPath);
    if (!deviceId) {
      await checkVault(vaultPath);
      return;
    }
    const autoImport = await autoImportNewLocalSkills({ vaultPath, deviceId });
    result.autoImported.push(...autoImport.adopted);
    result.autoImportConflicts.push(...autoImport.conflicts);
    const projectionApply = await applyLinks({
      vaultPath,
      deviceId,
      discardLocalChanges,
      skipBlockedPaths,
      requiredSkills,
      replaceUnmanagedPaths: [
        ...new Set([
          ...replaceUnmanagedPaths,
          ...autoImport.replaceUnmanagedPaths,
        ]),
      ],
      afterApply: async (preparedPlan) => {
        const instructionProviders = await reconcileGlobalInstructionProviders({ vaultPath, deviceId });
        result.instructionProviderConflicts.push(...instructionProviders.conflicts);
        result.instructionProviderBackups.push(...(instructionProviders.backups || []));
        const instructions = await applyGlobalInstructions({ vaultPath, deviceId, skipBlockedPaths });
        result.blockedPaths = [...preparedPlan.blockedPaths, ...(instructions.blockedPaths || [])];
        result.prunedInstructionProfiles.push(...(instructions.prunedProfiles || []));
        // Agent CLI failures come back as errors; only invalid vault plugin files stop the apply.
        // A sync that rebases reconciles twice; only its first pass retries failed installs or relists.
        const retryFailed = retryFailedPlugins && !pluginsReconciled;
        const reuseInventory = !relistPlugins || pluginsReconciled;
        pluginsReconciled = true;
        for (const [key, agent] of PLUGIN_RESULTS) {
          result[key] = mergePluginResults(result[key], await syncPlugins({
            vaultPath, deviceId, agent, retryFailed, reuseInventory, allowExpired: listPluginsAfter, ...pluginCommands,
          }));
        }
        const inventoryRevision = await readInventoryRevision(vaultPath);
        const scanned = await scanTargets({ vaultPath, deviceId, save: false });
        result.brokenLinks = scanned.brokenLinks;
        if (pull) {
          const pruned = await sweepUnusedSkills({
            vaultPath, deviceId, detected: scanned.detected, inventoryRevision,
            sweptPath,
          });
          result.prunedSkills.push(...pruned);
        }
        await checkVault(vaultPath);
        const detected = await withoutLateSkills({ vaultPath, device: scanned, seen: autoImport.seen });
        await markDeviceApplied({
          vaultPath, deviceId, detected, generation: preparedPlan.generation, inventoryRevision,
          blocked: result.blockedPaths.length > 0,
        });
      },
    });
    result.projectionOperations.push(...projectionApply.operations);
  }
  await reconcileLocalState();
  let committed = false;
  let pushed = false;
  let rebasedBeforePush = false;
  if (pushChanges && await isGitRepo(vaultPath)) {
    const commitMessage = `sync: update skills from ${deviceId || 'device'}`;
    const commitChanges = () => commitAllIfChanged(vaultPath, commitMessage, {
      // Recheck changes under the same lease as staging, including the latest device report.
      beforeStage: async () => {
        forgetContent();
        await recordStoredHashesOfNewSkills(vaultPath);
        await checkVault(vaultPath);
      },
    });
    committed = await commitChanges();
    if (committed || await hasLocalCommitsToPush(vaultPath)) {
      const pushResult = await pushWithPullRebaseRetry(vaultPath, {
        pull: async () => {
          await pullChanges();
          await reconcileLocalState();
          committed = await commitChanges() || committed;
        },
        beforePush: () => checkVaultForPush(vaultPath),
      });
      pushed = pushResult.pushed;
      rebasedBeforePush = pushResult.rebased;
    }
    // Without a cleanup journal there is nothing to clear, so skip counting commits again.
    if (sweptPath && await pathInfo(sweptPath) && !await hasLocalCommitsToPush(vaultPath)) {
      await rm(sweptPath, { force: true });
    }
  }
  return {
    committed,
    pushed,
    rebasedBeforePush,
    ...result,
    conflicts: await savedConflicts(vaultPath),
  };
}
