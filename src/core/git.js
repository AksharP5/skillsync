import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

import { withContentCache } from './content-cache.js';
import { assertSafePathSegment, exists, hashDirectory, pathInfo, readJson, readOptionalFile, writePrivateJson } from './fs.js';
import { withDirectoryLease } from './lease.js';
import { recoverMatrixAssignments, writeMatrixAssignments } from './matrix-assignment-transaction.js';

const checkoutPaths = new AsyncLocalStorage();

/** Asks Git where a checkout and its metadata are once per operation instead of once per use. */
export function withGitPathCache(operation) {
  return checkoutPaths.getStore() ? operation() : checkoutPaths.run(new Map(), operation);
}

// How long to wait for output after a command exits.
const OUTPUT_GRACE_MS = 1_000;

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env || {}) },
      stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let timedOut = false;
    let settled = false;
    let forceKill = null;
    const timeout = options.timeoutMs
      ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        forceKill = setTimeout(() => child.kill('SIGKILL'), 2_000);
        if (child.exitCode !== null || child.signalCode !== null) finishTimeout();
      }, options.timeoutMs)
      : null;
    const clearTimers = () => {
      if (timeout) clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(error);
    };
    const finishTimeout = () => {
      // Wait for the child to exit, but not for pipes inherited by descendants.
      child.stdout?.destroy();
      child.stderr?.destroy();
      fail(new Error(`${command} timed out after ${options.timeoutMs}ms`));
    };
    let stdout = '';
    let stderr = '';
    if (!options.inherit) {
      if (!options.onStdout) child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', options.onStdout ?? ((chunk) => { stdout += chunk; }));
      child.stderr?.on('data', (chunk) => { stderr += chunk; });
    }
    child.on('error', (error) => {
      fail(error);
    });
    const finish = (code) => {
      clearTimers();
      if (settled) return;
      if (code !== 0) {
        fail(Object.assign(
          new Error(`${command} ${args.join(' ')} failed (${code})\n${stderr || stdout}`),
          { stdout, stderr },
        ));
        return;
      }
      settled = true;
      resolve({ stdout, stderr, code });
    };
    child.on('exit', (code) => {
      if (timedOut) return finishTimeout();
      // A process the command left running, such as from a Git hook, can hold the pipes open for as long
      // as it lives. The command's own output is already in them, and setImmediate runs after it is read.
      setTimeout(() => setImmediate(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code);
      }), OUTPUT_GRACE_MS).unref();
    });
    child.on('close', finish);
  });
}

export async function commandExists(command) {
  try {
    await run('sh', ['-c', 'command -v -- "$1"', 'skillsync-command', command]);
    return true;
  } catch {
    return false;
  }
}

const ABANDONED_LOCK_MS = 60 * 60 * 1000;

// Git killed by a crash or power loss leaves its lock file behind, and every later command stops at it.
async function removeAbandonedLock({ message }, cwd) {
  const lock = /^(?!.*remote:).*Unable to create '(.+\.lock)': File exists/m.exec(message)?.[1];
  if (!lock) return false;
  const lockPath = path.resolve(cwd ?? '.', lock);
  const info = await pathInfo(lockPath);
  if (!info?.isFile() || Date.now() - info.mtimeMs < ABANDONED_LOCK_MS) return false;
  await rm(lockPath);
  return true;
}

export async function git(args, cwd, { env, ...options } = {}) {
  const start = () => run('git', args, {
    cwd,
    ...options,
    // Git hooks inherit their repository's checkout, object store, and history selectors.
    env: {
      GIT_DIR: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_IMPLICIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_PREFIX: undefined,
      GIT_OBJECT_DIRECTORY: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_QUARANTINE_PATH: undefined,
      GIT_GRAFT_FILE: undefined,
      GIT_SHALLOW_FILE: undefined,
      GIT_NO_REPLACE_OBJECTS: undefined,
      GIT_REPLACE_REF_BASE: undefined,
      GIT_NAMESPACE: undefined,
      ...env,
    },
  });
  return start().catch(async (error) => {
    if (!await removeAbandonedLock(error, cwd)) throw error;
    return start();
  });
}

const STALL_SECONDS = 60;

// Git waits forever on a connection that died without closing, such as after a laptop sleeps, and the
// sync lock stays held meanwhile. Git and SSH end the operation themselves, so a rebase is never cut short.
async function networkGit(args, cwd) {
  const { stdout } = await git(['config', '--get-regexp', '^(core\\.sshcommand|http\\.lowspeed(limit|time))$'], cwd)
    .catch(() => ({ stdout: '' }));
  const configured = (key) => stdout.split('\n').some((line) => line.startsWith(key));
  const env = {};
  if (!process.env.GIT_SSH_COMMAND && !process.env.GIT_SSH && !configured('core.sshcommand')) {
    env.GIT_SSH_COMMAND = `ssh -o ConnectTimeout=${STALL_SECONDS} -o ServerAliveInterval=15 -o ServerAliveCountMax=${STALL_SECONDS / 15}`;
  }
  if (!configured('http.lowspeed')) {
    env.GIT_HTTP_LOW_SPEED_LIMIT = process.env.GIT_HTTP_LOW_SPEED_LIMIT ?? '1';
    env.GIT_HTTP_LOW_SPEED_TIME = process.env.GIT_HTTP_LOW_SPEED_TIME ?? String(STALL_SECONDS);
  }
  return git(args, cwd, { env });
}

export async function gh(args, cwd, options = {}) {
  return run('gh', args, { cwd, ...options });
}

export async function isGitRepo(repoPath) {
  return exists(path.join(repoPath, '.git'));
}

const NEXT_PATH = '--skillsync-next-path';

async function resolveCheckout(repoPath) {
  // Git echoes options it does not know, which marks where each path ends even if one contains a newline.
  const { stdout } = await git(['rev-parse', '--show-toplevel', NEXT_PATH, '--absolute-git-dir', NEXT_PATH,
    '--git-path', 'skillsync'], repoPath);
  const [root, gitDir, privateRoot] = stdout.replace(/\n$/, '').split(`\n${NEXT_PATH}\n`);
  // skillsync/ is not one of Git's shared paths, so linked worktrees each get their own.
  return { root, gitDir, privateRoot: path.resolve(repoPath, privateRoot) };
}

async function checkoutOf(repoPath) {
  const cache = checkoutPaths.getStore();
  if (!cache) return resolveCheckout(repoPath);
  // Path resolution drops "..", which can name another checkout through a symlink.
  if (!cache.has(repoPath)) cache.set(repoPath, await resolveCheckout(repoPath));
  return cache.get(repoPath);
}

export async function assertGitWorktreeRoot(repoPath) {
  const { root } = await checkoutOf(repoPath);
  if (await realpath(repoPath) !== await realpath(root)) {
    throw new Error(`Vault path must be the Git worktree root. Git uses ${root} for ${repoPath}. Choose the checkout root when rerunning setup or connect.`);
  }
}

export async function ignoredGitPaths(repoPath) {
  if (!await isGitRepo(repoPath)) return [];
  const { stdout } = await git(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], repoPath);
  return stdout.split('\0').filter(Boolean);
}

// Each skill hashes against only its own ignored files, so the cost stays linear in vault size.
export async function ignoredSkillPaths(repoPath) {
  const bySkill = new Map();
  for (const file of await ignoredGitPaths(repoPath)) {
    const name = /^skills\/([^/]+)\//.exec(file)?.[1];
    if (!name) continue;
    if (bySkill.has(name)) bySkill.get(name).push(file);
    else bySkill.set(name, [file]);
  }
  return bySkill;
}

export async function hashSyncedDirectory(repoPath, relativePath, ignoredPaths, { legacy = false } = {}) {
  const directory = path.resolve(repoPath, relativePath);
  const ignored = ignoredPaths ?? await ignoredGitPaths(repoPath);
  const relativeDirectory = path.relative(repoPath, directory).split(path.sep).join(path.posix.sep);
  const prefix = relativeDirectory ? `${relativeDirectory}/` : '';
  return hashDirectory(directory, {
    exclude: ignored.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length)),
    legacy,
  });
}

export async function gitPrivatePath(repoPath, ...segments) {
  if (!await isGitRepo(repoPath)) return null;
  return path.join(
    (await checkoutOf(repoPath)).privateRoot,
    ...segments.map((segment) => assertSafePathSegment(segment, 'Private Git path segment')),
  );
}

/** Lets checks and hashes inside `operation` skip vault and target files that have not changed. */
export async function withVaultContentCache(vaultPath, operation) {
  return withContentCache(await gitPrivatePath(vaultPath, 'content-cache.json'), operation);
}

async function vaultReferencesRoot(vaultPath) {
  return await gitPrivatePath(vaultPath, 'references')
    || path.join(vaultPath, '.skillsync-local', 'references');
}

export async function inventoryRevisionPath(vaultPath) {
  return path.join(await vaultReferencesRoot(vaultPath), 'inventory.json');
}

export async function readInventoryRevision(vaultPath) {
  const revision = await readJson(await inventoryRevisionPath(vaultPath), null);
  if (revision?.updating === true) {
    throw new Error('Inventory update is incomplete; retry sync with pull enabled after repairing the failed write');
  }
  if (revision !== null && (typeof revision !== 'string' || !revision)) {
    throw new Error('Invalid inventory publication revision');
  }
  return revision;
}

// Callers own references. Persist this barrier before nontransactional report updates.
export async function beginInventoryUpdate(vaultPath) {
  await writePrivateJson(await inventoryRevisionPath(vaultPath), { updating: true });
}

// Callers own references. Even byte-identical reports represent a new observation.
export async function recordInventoryPublication(vaultPath) {
  await writePrivateJson(await inventoryRevisionPath(vaultPath), randomUUID());
}

// Matrix saves hold this gate before references. Git hooks run outside references.
export async function withMatrixPublication(vaultPath, operation) {
  const root = await gitPrivatePath(vaultPath, 'matrix-publication');
  if (!root) return operation();
  return withDirectoryLease(root, { label: 'matrix publication' }, operation);
}

function matrixAssignmentJournal(root) {
  return path.join(root, 'matrix-assignments.json');
}

function matrixAssignmentOptions(vaultPath, root) {
  return {
    vaultPath,
    journal: matrixAssignmentJournal(root),
    readHead: async () => {
      if (!await isGitRepo(vaultPath)) return null;
      const { stdout } = await git(['rev-parse', '--revs-only', 'HEAD'], vaultPath);
      return stdout.trim() || null;
    },
    beginReports: () => beginInventoryUpdate(vaultPath),
    finishReports: () => recordInventoryPublication(vaultPath),
  };
}

// Callers already hold the references lease.
export function writeMatrixAssignmentBatch(vaultPath, referencesRoot, updates) {
  return writeMatrixAssignments(matrixAssignmentOptions(vaultPath, referencesRoot), updates);
}

export async function recoverPendingMatrixAssignments(vaultPath) {
  const root = await vaultReferencesRoot(vaultPath);
  if (await pathInfo(matrixAssignmentJournal(root))) await withVaultReferences(vaultPath, () => {});
}

// Cooperating writers hold this lease from their fresh reads through commit/rollback.
// Projection callbacks may acquire references; references owners must not acquire projection.
export async function withVaultReferences(vaultPath, operation) {
  const root = await vaultReferencesRoot(vaultPath);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  return withDirectoryLease(root, { label: 'references update' }, async () => {
    await recoverMatrixAssignments(matrixAssignmentOptions(vaultPath, root));
    return operation(root);
  });
}

export async function cloneRepo(repo, repoPath) {
  if (await isGitRepo(repoPath)) return;
  await git(['clone', '--', repo, repoPath], undefined, { inherit: true });
}

const REBASE_STATE = ['rebase-merge', 'rebase-apply'];

async function rebaseInProgress(repoPath) {
  const { gitDir } = await checkoutOf(repoPath);
  for (const name of REBASE_STATE) {
    if (await exists(path.join(gitDir, name))) return true;
  }
  return false;
}

/** The commit a paused rebase started from. */
async function rebaseStart(repoPath) {
  const { gitDir } = await checkoutOf(repoPath);
  for (const name of REBASE_STATE) {
    const start = await readOptionalFile(path.join(gitDir, name, 'orig-head'));
    if (start !== null) return String(start).trim();
  }
  return null;
}

async function assertNoGitRebase(repoPath) {
  if (await rebaseInProgress(repoPath)) {
    throw new Error(`A Git rebase is already in progress in ${repoPath}. Finish or abort it before syncing.`);
  }
}

async function conflictedPaths(repoPath) {
  const { stdout } = await git(['diff', '--name-only', '--diff-filter=U', '-z'], repoPath);
  return stdout.split('\0').filter(Boolean);
}

const CONFLICTS = 'conflicts';

// Skills can be so alike that Git takes one deleted and one new skill for a rename, and moves edits between them.
// Git before 2.50 ignores this for its default merge strategy.
const rebaseGit = (args, repoPath) => git(['-c', 'merge.renames=false', '-c', 'core.editor=true', 'rebase', ...args], repoPath);
const KEEP_NAMES = ['--strategy=recursive', '--strategy-option=no-renames'];

// A skill is one unit, because half of one version and half of another may not work together.
const conflictUnit = (file) => /^skills\/[^/]+(?=\/)/.exec(file)?.[0] ?? file;

async function untrackedFiles(repoPath, ...units) {
  const { stdout } = await git([
    '--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...units,
  ], repoPath);
  return stdout.split('\0').filter(Boolean);
}

async function hasFiles(repoPath, revisionName, unit) {
  const { stdout } = await git(['--literal-pathspecs', 'ls-tree', '--name-only', '-z', revisionName, '--', unit], repoPath);
  return Boolean(stdout);
}

/** This device's versions that lost to another device's, until someone deletes the saved copy. */
export async function savedConflicts(repoPath) {
  const root = await gitPrivatePath(repoPath, CONFLICTS);
  if (!root || !await pathInfo(root)) return [];
  const saved = new Map();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const [folder, ...file] = path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep);
    if (!file.length) continue;
    const unit = conflictUnit(file.join('/'));
    const savedPath = path.join(root, folder, unit);
    saved.set(savedPath, { unit, savedPath });
  }
  return [...saved.keys()].sort().map((savedPath) => saved.get(savedPath));
}

/**
 * Settles what Git cannot merge during one pull. The version that reached the remote first stays in the vault,
 * and this device's version is saved outside it, so one conflict never stops the rest from syncing.
 */
function conflictKeeper(repoPath, { mine, remote }) {
  const units = new Set();
  const undeleted = [];
  let folder;
  async function save(unit, inTheWay) {
    const tracked = await hasFiles(repoPath, mine, unit);
    const untracked = [...new Set([
      ...await untrackedFiles(repoPath, unit),
      ...inTheWay.filter((file) => conflictUnit(file) === unit),
    ])];
    if (!tracked && !untracked.length) {
      undeleted.push(unit);
      return;
    }
    folder ??= await gitPrivatePath(repoPath, CONFLICTS, new Date().toISOString().replaceAll(':', '-'));
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (tracked) {
      const index = `${folder}.index`;
      const { gitDir } = await checkoutOf(repoPath);
      await git(['--literal-pathspecs', 'checkout', '--quiet', mine, '--', unit], folder, {
        env: { GIT_DIR: gitDir, GIT_WORK_TREE: folder, GIT_INDEX_FILE: index },
      }).finally(() => rm(index, { force: true }));
    }
    for (const file of untracked) {
      await cp(path.join(repoPath, file), path.join(folder, file), { verbatimSymlinks: true });
    }
    for (const file of untracked) await rm(path.join(repoPath, file));
  }
  async function restore(unit, source) {
    const { stdout: tracked } = await git(['--literal-pathspecs', 'ls-files', '--', unit], repoPath);
    // Git refuses to restore a path that is still in conflict.
    if (tracked) await git(['--literal-pathspecs', 'add', '--update', '--', unit], repoPath);
    else if (!await hasFiles(repoPath, source, unit)) return;
    await git(['--literal-pathspecs', 'restore', `--source=${source}`, '--staged', '--worktree', '--', unit], repoPath);
  }
  return {
    undeleted,
    async yield(paths, { source = remote, inTheWay = [] } = {}) {
      for (const unit of new Set(paths.map(conflictUnit))) {
        if (!units.has(unit)) await save(unit, inTheWay);
        units.add(unit);
        await restore(unit, source);
      }
    },
    // Local commits replayed after a conflict can change part of the version that won.
    async finish() {
      for (const unit of units) await restore(unit, remote);
    },
  };
}

// Git refuses to replace an untracked file and silently replaces an ignored one.
async function moveFilesInTheWay(repoPath, keeper, remote) {
  const { stdout } = await git(['diff', '--raw', '--no-abbrev', '--no-renames', '--diff-filter=A', '-z', 'HEAD', remote], repoPath);
  const added = stdout.split('\0');
  const present = new Map();
  for (let index = 0; index + 1 < added.length; index += 2) {
    const file = added[index + 1];
    const info = await pathInfo(path.join(repoPath, file)).catch((error) => {
      if (error.code === 'ENOTDIR') return null;
      throw error;
    });
    // Only a regular file can match what the pull brings. Anything else counts as different.
    if (info && !info.isDirectory()) present.set(file, info.isFile() ? added[index].split(' ')[3] : null);
  }
  if (!present.size) return;
  // On macOS, a tracked file whose name another device only recapitalized is found under both names.
  const spelling = (file) => file.normalize('NFC').toLowerCase();
  const tracked = new Set((await git(['ls-files', '-z'], repoPath)).stdout.split('\0').map(spelling));
  const inTheWay = [...present.keys()].filter((file) => !tracked.has(spelling(file)));
  const different = inTheWay.filter((file) => !present.get(file));
  const comparable = inTheWay.filter((file) => present.get(file));
  for (let start = 0; start < comparable.length; start += 1_000) {
    const files = comparable.slice(start, start + 1_000);
    const hashes = (await git(['hash-object', '--', ...files], repoPath)).stdout.split('\n');
    different.push(...files.filter((file, index) => hashes[index] !== present.get(file)));
  }
  await keeper.yield(different, { source: 'HEAD', inTheWay });
  for (const file of inTheWay) await rm(path.join(repoPath, file), { force: true });
}

/**
 * Merges `theirs` into `ours` without touching the checkout. Returns the merged text of each file that both sides
 * changed, or null where the two versions conflict.
 */
async function mergeInMemory(repoPath, base, ours, theirs) {
  const { gitDir } = await checkoutOf(repoPath);
  const folder = await gitPrivatePath(repoPath, `merge-${randomUUID()}`);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const env = { GIT_DIR: gitDir, GIT_WORK_TREE: folder, GIT_INDEX_FILE: path.join(folder, 'index') };
  try {
    await git(['read-tree', '-i', '-m', '--aggressive', base, ours, theirs], folder, { env });
    const { stdout } = await git(['ls-files', '--unmerged', '-z'], folder, { env });
    const files = [...new Set(stdout.split('\0').filter(Boolean).map((entry) => entry.slice(entry.indexOf('\t') + 1)))];
    const merged = new Map();
    for (let start = 0; start < files.length; start += 1_000) {
      const { stdout: copies } = await git([
        'checkout-index', '--temp', '--stage=all', '-z', '--', ...files.slice(start, start + 1_000),
      ], folder, { env });
      for (const copy of copies.split('\0').filter(Boolean)) {
        const separator = copy.indexOf('\t');
        const versions = copy.slice(0, separator).split(' ');
        const [before, first, second] = versions;
        // A dot marks a side that does not have the file. Git writes a link's target as if it were text.
        const comparable = versions.length === 3 && !versions.includes('.');
        merged.set(copy.slice(separator + 1), comparable
          ? await git(['merge-file', '--quiet', '-p', first, before, second], folder).then((result) => result.stdout, () => null)
          : null);
      }
    }
    return merged;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

// Agents read these files live, and a pull would show them conflict markers until they are settled.
async function settleEditsBeforePull(repoPath, keeper, { edits, remote, resolvable }) {
  const { stdout: base } = await git(['merge-base', edits, remote], repoPath);
  const merged = await mergeInMemory(repoPath, base.trim(), remote, edits);
  const conflicted = [...merged.keys()].filter((file) => merged.get(file) === null && !resolvable(file));
  await keeper.yield(conflicted, { source: 'HEAD' });
}

// A pull succeeds even when restoring the changes it stashed conflicts with what it pulled.
// Git then keeps the stash. After resolving, only a stash with staged edits still holds something, because
// Git does not restore those.
async function resolveAutostashConflicts(repoPath, settle, previousStash) {
  const paths = await conflictedPaths(repoPath);
  if (!paths.length) return;
  const stash = await latestStash(repoPath);
  await settle(paths);
  if (!stash || stash === previousStash) return;
  const nothingStaged = await git(['diff', '--quiet', `${stash}^1`, `${stash}^2`], repoPath).then(() => true, () => false);
  if (nothingStaged) await git(['stash', 'drop', '--quiet', 'stash@{0}'], repoPath);
}

async function revision(repoPath, name) {
  const { stdout } = await git(['rev-parse', '--revs-only', name], repoPath);
  return stdout.trim() || null;
}

const latestStash = (repoPath) => revision(repoPath, 'refs/stash');

// Each successful continuation can expose conflicts in the next local commit.
async function settleRebase(repoPath, settle, failure) {
  while (await rebaseInProgress(repoPath)) {
    const paths = await conflictedPaths(repoPath);
    if (!paths.length) throw failure;
    await settle(paths);
    failure = await rebaseGit(['--continue'], repoPath).then(() => failure, (error) => error);
  }
}

const PULL_RECORD = 'pull.json';

/**
 * Pulls and settles every conflict. `resolvable` names the files that `resolveConflicts` can merge.
 * Returns the skills and files that were deleted here but kept because another device changed them.
 */
export async function pullRebase(repoPath, { beforePull, resolvable = () => false, resolveConflicts } = {}) {
  if (!await isGitRepo(repoPath)) return [];
  return withVaultReferences(repoPath, async () => {
    await assertNoGitRebase(repoPath);
    await beginInventoryUpdate(repoPath);
    let failure;
    try {
      const previousHead = await revision(repoPath, 'HEAD');
      if (beforePull) await beforePull(previousHead);
      // Git cannot rebase a branch without commits.
      if (!previousHead) {
        await networkGit(['pull', '--rebase', '--autostash'], repoPath);
        return [];
      }
      await networkGit(['fetch', '--quiet'], repoPath);
      const remote = (await git(['rev-parse', '@{upstream}'], repoPath)).stdout.trim();
      if (remote === previousHead) return [];
      const edits = (await git(['stash', 'create'], repoPath)).stdout.trim();
      const keeper = conflictKeeper(repoPath, { mine: edits || previousHead, remote });
      const settle = async (paths) => {
        await keeper.yield(paths.filter((file) => !resolvable(file)));
        const mergeable = paths.filter(resolvable);
        if (!mergeable.length) return;
        if (await resolveConflicts(mergeable)) await git(['add', '--', ...mergeable], repoPath);
        else await keeper.yield(mergeable);
      };
      await moveFilesInTheWay(repoPath, keeper, remote);
      if (edits) await settleEditsBeforePull(repoPath, keeper, { edits, remote, resolvable });
      const previousStash = await latestStash(repoPath);
      await writePrivateJson(await gitPrivatePath(repoPath, PULL_RECORD), { head: previousHead });
      await rebaseGit(['--quiet', '--autostash', '--fork-point', ...KEEP_NAMES, '@{upstream}'], repoPath).catch(async (error) => {
        if (!await rebaseInProgress(repoPath)) throw error;
        try {
          await settleRebase(repoPath, settle, error);
        } catch (resolutionError) {
          // Restore the branch and autostash even if settling or staging itself failed.
          await git(['rebase', '--abort'], repoPath).catch((abortError) => {
            throw new AggregateError([resolutionError, abortError],
              `${resolutionError.message}\nGit could not abort the rebase: ${abortError.message}`);
          });
          throw resolutionError;
        }
      });
      await resolveAutostashConflicts(repoPath, settle, previousStash);
      await keeper.finish();
      await assertNoGitConflicts(repoPath);
      return keeper.undeleted;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await rm(await gitPrivatePath(repoPath, PULL_RECORD), { force: true });
      // A failed rebase can also have changed reports in the working tree.
      await recordInventoryPublication(repoPath).catch((error) => {
        if (!failure) throw error;
        throw new AggregateError([failure, error],
          `Git pull failed: ${failure.message}\nInventory revision could not be saved: ${error.message}`, {
            cause: failure,
          });
      });
    }
  });
}

export async function assertNoGitConflicts(repoPath) {
  if (!await isGitRepo(repoPath)) return;
  const { stdout } = await git(['ls-files', '--unmerged', '-z'], repoPath);
  if (stdout) {
    throw new Error(`Unresolved Git conflicts in ${repoPath}. Resolve them and stage the resolved files before syncing.`);
  }
  await assertNoGitRebase(repoPath);
}

// Git can outlive the sync that started it, so give it time to finish before undoing its rebase.
const ORPHANED_PULL_MS = 120_000;

// Aborting a rebase resets every tracked file, and agents can have edited some while it was paused.
async function keepEditsMadeSince(repoPath, error) {
  const conflicted = await conflictedPaths(repoPath);
  const [unstaged, staged, unlikeCommit] = await Promise.all([[], ['--cached', 'HEAD'], ['--cached', 'REBASE_HEAD']].map(async (sides) => {
    const { stdout } = await git(['diff', '--name-only', '--no-renames', '-z', ...sides], repoPath);
    return new Set(stdout.split('\0').filter(Boolean));
  }));
  // Git staged the commit it was replaying. Anything else in the index was staged since.
  const merged = await mergeInMemory(repoPath, 'REBASE_HEAD^', 'HEAD', 'REBASE_HEAD');
  for (const file of staged) {
    if (!unlikeCommit.has(file) || conflicted.includes(file)) continue;
    const { stdout } = await git(['show', `:${file}`], repoPath).catch(() => ({ stdout: null }));
    if (stdout === null || stdout !== merged.get(file)) unstaged.add(file);
  }
  const edited = [...unstaged].filter((file) => !conflicted.includes(file));
  if (edited.length) {
    throw new Error(`${error.message} These files were edited after a sync was interrupted: ${edited.join(', ')}.`);
  }
  // Git changed the conflicted files itself, so an edit to one cannot be told apart. Keep a copy of each.
  const backup = await gitPrivatePath(repoPath, 'interrupted-pulls', randomUUID());
  for (const file of conflicted) {
    const source = path.join(repoPath, file);
    if (await pathInfo(source)) await cp(source, path.join(backup, file), { verbatimSymlinks: true });
  }
}

/** Undoes a rebase and resolves conflicts left by a sync that was killed during its pull. */
export async function finishInterruptedPull(repoPath, resolveConflicts) {
  await assertNoGitConflicts(repoPath).catch(async (error) => {
    await withVaultReferences(repoPath, async () => {
      if (await rebaseInProgress(repoPath)) {
        // Without this record, the rebase belongs to the user.
        const record = await gitPrivatePath(repoPath, PULL_RECORD);
        const pull = await pathInfo(record);
        if (!pull || Date.now() - pull.mtimeMs < ORPHANED_PULL_MS) throw error;
        const { head } = await readJson(record);
        if (head !== await rebaseStart(repoPath)) throw error;
        await keepEditsMadeSince(repoPath, error);
        await git(['rebase', '--abort'], repoPath);
      }
      if (!(await git(['ls-files', '--unmerged'], repoPath)).stdout) return;
      const paths = await conflictedPaths(repoPath);
      if (!paths.length || !await resolveConflicts(paths)) throw error;
      await git(['add', '--', ...paths], repoPath);
    });
  });
}

export async function push(repoPath) {
  if (!await isGitRepo(repoPath)) return;
  await networkGit(['push'], repoPath);
}

export function isPushRejectedBecauseRemoteHasWork(error) {
  const message = error?.message || String(error || '');
  return /\[rejected\]/i.test(message) && (
    /fetch first/i.test(message)
    || /non-fast-forward/i.test(message)
    || /failed to push some refs/i.test(message)
  );
}

export async function pushWithPullRebaseRetry(repoPath, { beforePush, pull = () => pullRebase(repoPath) } = {}) {
  if (!await isGitRepo(repoPath)) return { pushed: false, rebased: false };
  try {
    if (beforePush) await beforePush();
    await push(repoPath);
    return { pushed: true, rebased: false };
  } catch (error) {
    if (!isPushRejectedBecauseRemoteHasWork(error)) throw error;
    await pull();
    if (beforePush) await beforePush();
    await push(repoPath);
    return { pushed: true, rebased: true };
  }
}

export async function hasLocalCommitsToPush(repoPath) {
  if (!await isGitRepo(repoPath)) return false;
  try {
    const { stdout } = await git(['rev-list', '--count', '@{u}..HEAD'], repoPath);
    return Number(stdout.trim()) > 0;
  } catch {
    return false;
  }
}

export async function statusPorcelain(repoPath) {
  if (!await isGitRepo(repoPath)) return '';
  const { stdout } = await git(['status', '--porcelain'], repoPath);
  return stdout.trim();
}

export async function commitAllIfChanged(repoPath, message) {
  if (!await isGitRepo(repoPath)) return false;
  return withMatrixPublication(repoPath, async () => {
    const staged = await withVaultReferences(repoPath, async () => {
      // Unmerged files always appear in the status, so a clean one leaves only a paused rebase to rule out.
      if (!await statusPorcelain(repoPath)) {
        await assertNoGitRebase(repoPath);
        return false;
      }
      await assertNoGitConflicts(repoPath);
      await git(['add', '-A'], repoPath);
      return Boolean(await statusPorcelain(repoPath));
    });
    if (!staged) return false;
    await git(['commit', '-m', message], repoPath);
    return true;
  });
}
