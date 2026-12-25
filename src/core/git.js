import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

import { withContentCache } from './content-cache.js';
import { assertSafePathSegment, exists, hashDirectory, pathInfo, readJson, writePrivateJson } from './fs.js';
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

export async function git(args, cwd, { env, ...options } = {}) {
  return run('git', args, {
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

async function rebaseInProgress(repoPath) {
  const { gitDir } = await checkoutOf(repoPath);
  for (const name of ['rebase-merge', 'rebase-apply']) {
    if (await exists(path.join(gitDir, name))) return true;
  }
  return false;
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

function editConflictError(repoPath, paths) {
  return new Error(`Local edits in the vault conflict with changes from another device: ${paths.join(', ')}. `
    + 'Your edits are still in place and nothing was synced. To combine them, commit your edits in '
    + `${repoPath}, run git pull --rebase there and resolve the conflict. Then sync again.`);
}

// Agents read these files live, and a pull would show them conflict markers until it is undone.
// So merge the edits in memory first. Anything this cannot answer, including Git before 2.38, is left to the pull.
async function assertEditsMerge(repoPath, resolvable) {
  const edits = await git(['stash', 'create'], repoPath).then(({ stdout }) => stdout.trim(), () => '');
  if (!edits) return;
  await networkGit(['fetch', '--quiet'], repoPath);
  const behind = await git(['merge-base', '--is-ancestor', 'HEAD', '@{upstream}'], repoPath).then(() => true, () => false);
  if (!behind) return;
  const { stdout } = await git([
    'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', '@{upstream}', edits,
  ], repoPath).catch((error) => error);
  const [, ...paths] = (stdout ?? '').split('\0').filter(Boolean);
  if (paths.length && !resolvable?.(paths)) throw editConflictError(repoPath, paths);
}

// A pull succeeds even when restoring the changes it stashed conflicts with what it pulled.
// Git then keeps the stash. After resolving, only a stash with staged edits still holds something, because
// Git does not restore those. Otherwise put the checkout back, since agents read these files and would see conflict markers.
async function resolveAutostashConflicts(repoPath, resolveConflicts, { head, stash: previousStash }) {
  const paths = await conflictedPaths(repoPath);
  if (!paths.length) return;
  const stash = await latestStash(repoPath);
  if (await resolveConflicts?.(paths)) {
    await git(['add', '--', ...paths], repoPath);
    if (!stash || stash === previousStash) return;
    const nothingStaged = await git(['diff', '--quiet', `${stash}^1`, `${stash}^2`], repoPath).then(() => true, () => false);
    if (nothingStaged) await git(['stash', 'drop', '--quiet', 'stash@{0}'], repoPath);
    return;
  }
  // Only undo a pull whose own stash certainly holds everything that was here before it.
  if (!stash || stash === previousStash || !head || await revision(repoPath, `${stash}^1`) !== head) return;
  await git(['reset', '--hard', '--quiet', head], repoPath);
  await git(['stash', 'apply', '--index', '--quiet', stash], repoPath);
  const restored = await Promise.all([
    git(['diff', '--quiet', stash, '--'], repoPath),
    git(['diff', '--cached', '--quiet', `${stash}^2`, '--'], repoPath),
  ]).then(() => true, () => false);
  if (restored && await latestStash(repoPath) === stash) await git(['stash', 'drop', '--quiet', 'stash@{0}'], repoPath);
  throw editConflictError(repoPath, paths);
}

async function revision(repoPath, name) {
  const { stdout } = await git(['rev-parse', '--revs-only', name], repoPath);
  return stdout.trim() || null;
}

const latestStash = (repoPath) => revision(repoPath, 'refs/stash');

// Each successful continuation can expose conflicts in the next local commit.
async function settleRebase(repoPath, resolveConflicts, failure) {
  while (await rebaseInProgress(repoPath)) {
    const paths = await conflictedPaths(repoPath);
    if (!paths.length || !resolveConflicts || !await resolveConflicts(paths)) {
      throw new Error([
        `Remote vault changes conflict with local commits${paths.length ? ` in ${paths.join(', ')}` : ''}.`,
        `Run git pull --rebase in ${repoPath}, resolve the conflicts, finish with git rebase --continue, then sync again.`,
        failure.message,
      ].join('\n'));
    }
    await git(['add', '--', ...paths], repoPath);
    failure = await git(['-c', 'core.editor=true', 'rebase', '--continue'], repoPath).then(() => failure, (error) => error);
  }
}

const PULL_RECORD = 'pull.json';

export async function pullRebase(repoPath, { beforePull, resolvable, resolveConflicts } = {}) {
  if (!await isGitRepo(repoPath)) return;
  return withVaultReferences(repoPath, async () => {
    await assertNoGitRebase(repoPath);
    await beginInventoryUpdate(repoPath);
    let failure;
    try {
      const previousHead = await revision(repoPath, 'HEAD');
      if (previousHead) await assertEditsMerge(repoPath, resolvable);
      const previousStash = await latestStash(repoPath);
      if (beforePull) await beforePull(previousHead);
      await writePrivateJson(await gitPrivatePath(repoPath, PULL_RECORD), { head: previousHead });
      await networkGit(['pull', '--rebase', '--autostash'], repoPath).catch(async (error) => {
        if (!await rebaseInProgress(repoPath)) throw error;
        try {
          await settleRebase(repoPath, resolveConflicts, error);
        } catch (resolutionError) {
          // Restore the branch and autostash even if the resolver or staging itself failed.
          await git(['rebase', '--abort'], repoPath).catch((abortError) => {
            throw new AggregateError([resolutionError, abortError],
              `${resolutionError.message}\nGit could not abort the rebase: ${abortError.message}`);
          });
          throw resolutionError;
        }
      });
      await resolveAutostashConflicts(repoPath, resolveConflicts, { head: previousHead, stash: previousStash });
      await assertNoGitConflicts(repoPath);
      return previousHead;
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
  const { stdout } = await git(['diff', '--name-only', '-z'], repoPath);
  const edited = [...new Set(stdout.split('\0').filter(Boolean))].filter((file) => !conflicted.includes(file));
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
        const pull = await pathInfo(await gitPrivatePath(repoPath, PULL_RECORD));
        if (!pull || Date.now() - pull.mtimeMs < ORPHANED_PULL_MS) throw error;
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

export async function pushWithPullRebaseRetry(repoPath, { beforePush, beforePullRebase, afterPullRebase, resolveConflicts } = {}) {
  if (!await isGitRepo(repoPath)) return { pushed: false, rebased: false };
  try {
    if (beforePush) await beforePush();
    await push(repoPath);
    return { pushed: true, rebased: false };
  } catch (error) {
    if (!isPushRejectedBecauseRemoteHasWork(error)) throw error;
    const previousHead = await pullRebase(repoPath, { beforePull: beforePullRebase, resolveConflicts });
    if (afterPullRebase) await afterPullRebase(previousHead);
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
