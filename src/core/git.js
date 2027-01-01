import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm } from 'node:fs/promises';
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
      stdio: options.inherit ? 'inherit' : [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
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
    child.on('error', fail);
    if (child.stdin) {
      child.stdin.on('error', fail);
      child.stdin.end(options.input);
    }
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

// Git hooks inherit their repository's checkout, object store, and history selectors.
function gitEnvironment(env) {
  const settings = Number(process.env.GIT_CONFIG_COUNT) || 0;
  return {
    // Git leaves new objects and the index for the system to save later. A power cut before that empties them,
    // and then no sync can read the vault.
    GIT_CONFIG_COUNT: String(settings + 2),
    [`GIT_CONFIG_KEY_${settings}`]: 'core.fsync',
    [`GIT_CONFIG_VALUE_${settings}`]: 'added',
    // By default Git on a Mac flushes only as far as the drive's own cache. Git calls batch as safe as fsync there.
    [`GIT_CONFIG_KEY_${settings + 1}`]: 'core.fsyncMethod',
    [`GIT_CONFIG_VALUE_${settings + 1}`]: process.platform === 'darwin' ? 'batch' : 'fsync',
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
  };
}

export async function git(args, cwd, { env, ...options } = {}) {
  // A split private index would share files with the live one, and Git could expire those the live index needs.
  const settings = env?.GIT_INDEX_FILE ? ['-c', 'core.splitIndex=false'] : [];
  return run('git', [...settings, ...args], { cwd, ...options, env: gitEnvironment(env) });
}

// A strict line-ending check would refuse files that Git can store and check out again.
const stageAll = (repoPath, options) => git(['-c', 'core.safecrlf=false', 'add', '-A'], repoPath, options);

// GitHub rejects every push that contains a larger file, even one that a later commit deletes.
export const MAX_PUSHED_BYTES = 100 * 1024 * 1024;

// Git also lists deleted files, and their folder may be a file or a link now.
function statOf(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

/**
 * Refuses new or changed files that GitHub would, except the ones Git ignores or stores through a filter such as LFS.
 * `sourcePath` looks at a folder outside the vault as if it were the vault's checkout. Returns the new and changed files.
 */
export async function assertPushableFiles(repoPath, sourcePath) {
  const root = sourcePath ?? repoPath;
  const { gitDir, privateRoot } = await checkoutOf(repoPath);
  const checkout = sourcePath ? [`--git-dir=${gitDir}`, `--work-tree=${sourcePath}`] : [];
  const env = sourcePath && { GIT_INDEX_FILE: path.join(privateRoot, 'no-index') };
  const { stdout } = await git([...checkout, 'ls-files', '--others', '--modified', '--exclude-standard', '-z'], root, { env });
  const files = stdout.split('\0').filter(Boolean);
  const sizes = new Map(files
    .map((file) => [file, statOf(path.join(root, file))?.size ?? 0])
    .filter(([, size]) => size > MAX_PUSHED_BYTES));
  if (!sizes.size) return files;
  const { stdout: attributes } = await git([...checkout, 'check-attr', '-z', 'filter', '--', ...sizes.keys()], root, { env });
  const filtered = new Set([...attributes.matchAll(/([^\0]+)\0filter\0([^\0]+)\0/g)]
    .filter(([, , filter]) => filter !== 'unspecified' && filter !== 'unset').map(([, file]) => file));
  const refused = [...sizes].filter(([file]) => !filtered.has(file))
    .map(([file, size]) => `- ${file} (${(size / 1024 / 1024).toFixed(1)} MB)`);
  if (!refused.length) return files;
  throw Object.assign(
    new Error(`GitHub does not accept files over 100 MB. Shrink them, move them out of the skill folder or list them in its .gitignore file:\n${refused.join('\n')}`),
    { code: 'SKILLSYNC_CHECK_FAILED' },
  );
}

async function signsCommits(repoPath) {
  const { stdout } = await git(['config', '--type=bool', '--get', 'commit.gpgsign'], repoPath).catch(() => ({ stdout: '' }));
  return stdout.trim() === 'true';
}

/** Read a history in one Git process, keeping only the current blob in memory. */
export async function readGitBlobs(root, entries, inspect, env) {
  let index = 0;
  let header = '';
  let remaining = null;
  let parts = [];
  let failure;
  function read(chunk) {
    // git cat-file --batch writes "<id> blob <byte count>\n<bytes>\n" per request.
    while (chunk.length) {
      if (remaining === null) {
        const newline = chunk.indexOf(10);
        if (newline < 0) {
          header += chunk.toString('ascii');
          return;
        }
        const [id, type, length] = (header + chunk.toString('ascii', 0, newline)).split(' ');
        if (id !== entries[index]?.blob || type !== 'blob' || !/^\d+$/.test(length)) {
          throw new Error('Unexpected response while reading Git blobs');
        }
        header = '';
        remaining = Number(length);
        chunk = chunk.subarray(newline + 1);
      }
      if (chunk.length <= remaining) {
        parts.push(chunk);
        remaining -= chunk.length;
        return;
      }
      if (chunk[remaining] !== 10) throw new Error('Missing Git blob terminator');
      parts.push(chunk.subarray(0, remaining));
      inspect(entries[index++], parts.length === 1 ? parts[0] : Buffer.concat(parts));
      parts = [];
      chunk = chunk.subarray(remaining + 1);
      remaining = null;
    }
  }
  await git(['cat-file', '--batch'], root, {
    env,
    input: entries.map(({ blob }) => `${blob}\n`).join(''),
    onStdout(chunk) {
      if (failure) return;
      try {
        read(chunk);
      } catch (error) {
        failure = error;
      }
    },
  });
  if (failure) throw failure;
  if (index !== entries.length || header) throw new Error('Incomplete response while reading Git blobs');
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
    '--git-path', 'skillsync', NEXT_PATH, '--git-path', 'objects'], repoPath);
  const [root, gitDir, privateRoot, objects] = stdout.replace(/\n$/, '').split(`\n${NEXT_PATH}\n`);
  // skillsync/ is not one of Git's shared paths, so linked worktrees each get their own.
  return { root, gitDir, privateRoot: path.resolve(repoPath, privateRoot), objects: path.resolve(repoPath, objects) };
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

export async function ignoredGitPaths(repoPath, directory) {
  if (!await isGitRepo(repoPath)) return [];
  const args = ['--literal-pathspecs', 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'];
  if (directory) args.push('--', directory);
  const { stdout } = await git(args, repoPath);
  return stdout.split('\0').filter(Boolean);
}

// Each skill hashes against only its own ignored files, so the cost stays linear in vault size.
export async function ignoredSkillPaths(repoPath) {
  const bySkill = new Map();
  for (const file of await ignoredGitPaths(repoPath, 'skills')) {
    const name = /^skills\/([^/]+)\//.exec(file)?.[1];
    if (!name) continue;
    if (bySkill.has(name)) bySkill.get(name).push(file);
    else bySkill.set(name, [file]);
  }
  return bySkill;
}

export async function hashSyncedDirectory(repoPath, relativePath, ignoredPaths, { legacy = false, inspected } = {}) {
  const directory = path.resolve(repoPath, relativePath);
  const relativeDirectory = path.relative(repoPath, directory).split(path.sep).join(path.posix.sep);
  const ignored = ignoredPaths ?? await ignoredGitPaths(repoPath, relativeDirectory);
  const prefix = relativeDirectory ? `${relativeDirectory}/` : '';
  return hashDirectory(directory, {
    exclude: ignored.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length)),
    legacy,
    inspected,
  });
}

/**
 * Hashes skills from the bytes and file names Git stores. A line-ending rule, a filter or macOS Unicode
 * handling can give two devices different files for the same commit, and only the stored version is shared.
 */
export async function hashStoredSkills(repoPath, names) {
  const hashes = new Map();
  if (!names.length || !await isGitRepo(repoPath)) return hashes;
  const { gitDir, privateRoot, objects } = await checkoutOf(repoPath);
  await mkdir(privateRoot, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(path.join(privateRoot, 'stored-'));
  const env = {
    GIT_INDEX_FILE: path.join(folder, 'index'),
    // These files may hold a secret that the vault check is about to reject, so keep them out of the repository.
    GIT_OBJECT_DIRECTORY: path.join(folder, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
  };
  try {
    await mkdir(env.GIT_OBJECT_DIRECTORY);
    // Git compares file times with the index's own time to spot edits it could otherwise miss.
    await cp(path.join(gitDir, 'index'), env.GIT_INDEX_FILE, { preserveTimestamps: true }).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await stageAll(repoPath, { env });
    const { stdout } = await git(['ls-files', '--stage', '-z', '--', 'skills'], repoPath, { env });
    const wanted = new Set(names);
    const files = [];
    for (const entry of stdout.split('\0')) {
      const [, blob, name, relativePath] = /^\S+ (\S+) 0\tskills\/([^/]+)\/(.+)$/s.exec(entry) ?? [];
      if (wanted.has(name) && path.posix.basename(relativePath) !== '.DS_Store') files.push({ blob, name, relativePath });
    }
    files.sort((left, right) => (left.relativePath < right.relativePath ? -1 : 1));
    const digests = new Map(names.map((name) => [name, createHash('sha256')]));
    await readGitBlobs(repoPath, files, ({ name, relativePath }, content) => {
      digests.get(name).update(`${relativePath}\0${content.length}\0`).update(content).update('\0');
    }, env);
    const stored = new Set(files.map(({ name }) => name));
    for (const [name, digest] of digests) if (stored.has(name)) hashes.set(name, `sha256-v2:${digest.digest('hex')}`);
    return hashes;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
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
  const revision = await readJson(await inventoryRevisionPath(vaultPath), null).catch((error) => {
    // A power cut during an update can leave this note empty.
    if (error instanceof SyntaxError) return { updating: true };
    throw error;
  });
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
  await writePrivateJson(await inventoryRevisionPath(vaultPath), { updating: true }, { flush: false });
}

// Callers own references. Even byte-identical reports represent a new observation.
export async function recordInventoryPublication(vaultPath) {
  await writePrivateJson(await inventoryRevisionPath(vaultPath), randomUUID(), { flush: false });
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
    // An edit to a half-updated vault can leave a third version that stops the pull from ever finishing.
    await resumeCheckout(vaultPath, path.join(path.dirname(root), 'pulls', 'checkout.json'));
    return operation(root);
  });
}

export async function cloneRepo(repo, repoPath) {
  if (await isGitRepo(repoPath)) return;
  // Later checks look for this name, which clone.defaultRemoteName can change.
  await git(['clone', '--origin', 'origin', '--', repo, repoPath], undefined, { inherit: true });
}

/** The lock files that block a sync. A live Git command removes its own, but a killed one leaves them behind. */
export async function gitLocks(repoPath) {
  if (!await isGitRepo(repoPath)) return [];
  const branch = await git(['symbolic-ref', '--quiet', 'HEAD'], repoPath).then(({ stdout }) => stdout.trim(), () => 'HEAD');
  const { stdout: upstream } = await git(['for-each-ref', '--count=1', '--format=%(upstream)', branch], repoPath);
  const names = new Set(['index.lock', 'HEAD.lock', 'packed-refs.lock', `${branch}.lock`]);
  if (upstream.trim()) names.add(`${upstream.trim()}.lock`);
  const locks = [];
  for (const name of names) {
    const { stdout } = await git(['rev-parse', '--git-path', name], repoPath);
    const lockPath = path.resolve(repoPath, stdout.replace(/\n$/, ''));
    const info = await pathInfo(lockPath);
    if (info) locks.push({ lockPath, info });
  }
  return locks;
}

// Tools with Git built in do not appear as Git processes, but they hold a lock only for a moment.
const DEAD_LOCK_MS = 120_000;
// ps rounds a process's age down to a whole second.
const PROCESS_AGE_ERROR_MS = 2_000;

async function oldestGitStart() {
  const now = Date.now();
  const { stdout } = await run('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'etime=', '-o', 'comm=']);
  const processes = [...stdout.matchAll(/^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+?)\s*$/gm)]
    .map(([, pid, days = 0, hours = 0, minutes, seconds, command]) => ({
      pid: Number(pid),
      started: now - (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000,
      command: path.basename(command),
    }));
  if (!processes.some(({ pid }) => pid === process.pid)) throw new Error('Could not read the process list');
  return Math.min(...processes.filter(({ command }) => /^git(?:-|$)/.test(command)).map(({ started }) => started));
}

/** Removes locks older than every running Git command. A commit left open in an editor keeps its lock. */
export async function removeDeadLocks(repoPath) {
  const idle = (await gitLocks(repoPath))
    .filter(({ info }) => info.isFile() && Date.now() - info.mtimeMs >= DEAD_LOCK_MS);
  if (!idle.length) return [];
  const oldestStart = await oldestGitStart();
  const removed = [];
  for (const { lockPath, info } of idle) {
    if (oldestStart - PROCESS_AGE_ERROR_MS <= info.mtimeMs) continue;
    const current = await pathInfo(lockPath);
    if (current?.ino !== info.ino || current.mtimeMs !== info.mtimeMs) continue;
    await rm(lockPath);
    removed.push(lockPath);
  }
  return removed;
}

async function rebaseInProgress(repoPath) {
  const { gitDir } = await checkoutOf(repoPath);
  for (const name of ['rebase-merge', 'rebase-apply']) {
    if (await exists(path.join(gitDir, name))) return true;
  }
  return false;
}

const GIT_OPERATIONS = [
  ['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['sequencer', 'sequence'],
];

async function gitOperationInProgress(repoPath) {
  if (await rebaseInProgress(repoPath)) return 'rebase';
  const { gitDir } = await checkoutOf(repoPath);
  for (const [name, operation] of GIT_OPERATIONS) {
    if (await exists(path.join(gitDir, name))) return operation;
  }
}

async function assertNoGitOperation(repoPath) {
  const operation = await gitOperationInProgress(repoPath);
  if (operation) {
    throw new Error(`A Git ${operation} is already in progress in ${repoPath}. Finish or abort it before syncing.`);
  }
}

async function conflictedPaths(repoPath) {
  const { stdout } = await git(['diff', '--name-only', '--diff-filter=U', '-z'], repoPath);
  return stdout.split('\0').filter(Boolean);
}

const CONFLICTS = 'conflicts';
const ORPHANED_PULL_MS = 120_000;

// Skills can be so alike that Git takes one deleted and one new skill for a rename, and moves edits between them.
// Git before 2.50 ignores this for its default merge strategy.
const rebaseGit = (args, repoPath) => git([
  '-c', 'merge.renames=false', '-c', 'rebase.updateRefs=false', 'rebase', ...args,
], repoPath, { env: { GIT_EDITOR: 'true' } });
const KEEP_NAMES = ['--strategy=recursive', '--strategy-option=no-renames'];

// A skill is one unit, because half of one version and half of another may not work together.
const conflictUnit = (file) => /^skills\/[^/]+(?=\/)/.exec(file)?.[0] ?? file;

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

async function revision(repoPath, name) {
  const { stdout } = await git(['rev-parse', '--verify', name], repoPath);
  return stdout.trim();
}

/** The commit that the vault's branch follows on GitHub. */
export async function upstreamCommit(repoPath) {
  return revision(repoPath, '@{upstream}').catch(async (error) => {
    const branch = await git(['symbolic-ref', '--short', 'HEAD'], repoPath).then(({ stdout }) => stdout.trim(), () => null);
    if (!branch) {
      throw new Error(`The vault at ${repoPath} is not on a branch, so SkillSync cannot sync it. Switch back to the vault's branch, for example with git switch main, then sync again.`, { cause: error });
    }
    const { stdout: followed } = await git(['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`], repoPath);
    if (followed.trim()) throw error;
    throw new Error(`Branch ${branch} in ${repoPath} does not follow a branch on GitHub, so SkillSync cannot sync it. Switch to the vault's branch, or choose one with git branch --set-upstream-to, then sync again.`, { cause: error });
  });
}

// An interrupted checkout may already have written the incoming file. Compare
// raw bytes so Git clean filters cannot hide edits to an ignored file.
async function matchesCheckout(repoPath, file, entry) {
  const [mode, , oid] = entry.split(' ');
  const location = path.join(repoPath, file);
  const info = await pathInfo(location);
  if (info?.isSymbolicLink() && mode === '120000') {
    const input = await readlink(location, 'buffer');
    return (await git(['hash-object', '--stdin'], repoPath, { input })).stdout.trim() === oid;
  }
  if (!info?.isFile() || mode !== (info.mode & 0o100 ? '100755' : '100644')) return false;
  return (await git(['hash-object', '--no-filters', '--', file], repoPath)).stdout.trim() === oid;
}

// Git may stage a checkout as a gitlink, ordinary files, or nothing at all.
// Inspect the directories read-tree will touch, including everything below
// a directory that an incoming file will replace.
async function checkCheckoutPaths(repoPath, { working, tree }, env, units) {
  const { stdout } = await git([
    'diff-tree', '-r', '--no-renames', '--ignore-submodules=none', '--name-status', '-z', working, tree, '--',
  ], repoPath);
  const checked = new Set();
  function checkDirectory(relative) {
    if (checked.has(relative)) return true;
    const folder = path.join(repoPath, relative);
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return false;
    // A linked worktree has a .git file. A leftover .git directory can
    // contain only ignored files that normal deletion recovery must save.
    const metadata = path.join(folder, '.git');
    const marker = lstatSync(metadata, { throwIfNoEntry: false });
    if (marker && (!marker.isDirectory() || lstatSync(path.join(metadata, 'HEAD'), { throwIfNoEntry: false }))) {
      throw new Error(`Cannot pull over nested Git repository ${relative}. Move it outside the vault and retry.`);
    }
    checked.add(relative);
    return true;
  }

  const entries = stdout.split('\0');
  const replaced = [];
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const status = entries[i];
    const file = entries[i + 1];
    let relative = '';
    for (const part of file.split('/')) {
      relative = relative ? `${relative}/${part}` : part;
      if (!checkDirectory(relative)) break;
      if (relative === file && status !== 'D') replaced.push(relative);
    }
  }
  if (!replaced.length) return;
  const pending = [...replaced];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of await readdir(path.join(repoPath, directory), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(directory, entry.name);
      if (checkDirectory(child)) pending.push(child);
    }
  }

  // When read-tree replaces a directory, it can silently discard edited
  // children. The rebuilt recovery index also contains new, untracked files.
  const { stdout: edits } = await git([
    'diff', '--no-renames', '--name-only', '--diff-filter=AMT', '-z', working, '--',
  ], repoPath, { env });
  if (!edits) return;
  const spelling = await checkoutSpelling(repoPath);
  const folders = new Set(replaced.map(spelling));
  for (const file of edits.split('\0').filter(Boolean)) {
    for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent)) {
      if (!folders.has(spelling(parent))) continue;
      units.add(conflictUnit(parent));
      break;
    }
  }
}

/** Spells a path the same way for every name that a case-insensitive disk treats as one file. */
export function foldedPath(file) {
  return file.normalize('NFC').toLowerCase();
}

// Returns the first two paths, files or folders, that a case-insensitive disk would merge.
function clashingPaths(files) {
  const spellings = new Map();
  for (const file of files) {
    for (let current = file; current !== '.'; current = path.posix.dirname(current)) {
      const folded = foldedPath(current);
      const known = spellings.get(folded);
      if (known === current) break;
      if (known) return [known, current].sort();
      spellings.set(folded, current);
    }
  }
  return null;
}

// The system writes files to disk up to half a minute late. If Git records them first, a power cut in between
// leaves empty files that look like local edits, and the next sync sends them to every device.
async function flushFiles(repoPath, files) {
  const pending = files.map((file) => path.join(repoPath, file)).filter((file) => statOf(file)?.isFile());
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (pending.length) {
      const handle = await open(pending.pop());
      await handle.sync().finally(() => handle.close());
    }
  }));
}

async function listedPaths(repoPath, ...args) {
  return (await git([...args, '-z'], repoPath)).stdout.split('\0').filter(Boolean);
}

function treePaths(repoPath, tree) {
  return listedPaths(repoPath, 'ls-tree', '-r', '--name-only', tree);
}

/** Finds two paths in `head` that a Mac would merge. A vault that already published such a pair works on Linux, so leave it alone. */
export async function newPathClash(repoPath, head, published) {
  const clash = clashingPaths(await treePaths(repoPath, head));
  return clash && !(published && clashingPaths(await treePaths(repoPath, published))) ? clash : null;
}

function ignoresSpelling(repoPath) {
  return exists(path.join(repoPath, '.GIT'));
}

// A disk that merged two names shows one file for both. Deleting either name there, even to follow a fix
// made elsewhere, would delete the other, so nothing may pull into that checkout or commit from it.
export async function assertNoMergedPaths(repoPath) {
  if (!await ignoresSpelling(repoPath)) return;
  const clash = clashingPaths(await listedPaths(repoPath, 'ls-files'));
  if (!clash) return;
  throw new Error(`${clash[0]} and ${clash[1]} have the same name on this disk, which kept only one of them. Rename or remove one on a Linux device and sync it. Then move ${repoPath} somewhere safe and run skillsync connect again.`);
}

async function assertDiskHoldsTree(repoPath, tree) {
  if (!await ignoresSpelling(repoPath)) return;
  const clash = clashingPaths(await treePaths(repoPath, tree));
  if (!clash) return;
  throw new Error(`${clash[0]} and ${clash[1]} have the same name on this disk, which can keep only one of them. Rename or remove one on the device that added it and sync that device. Then sync here again.`);
}

async function checkoutSpelling(repoPath) {
  const ignoreCase = await git(['config', '--bool', 'core.ignorecase'], repoPath)
    .then(({ stdout }) => stdout.trim() === 'true', () => false);
  return ignoreCase ? foldedPath : (file) => file;
}

// Git silently replaces ignored files, even when a directory on one side is a file on the other.
async function ignoredCollisions(repoPath, tree, env, resuming = false) {
  const { stdout } = await git(['ls-files', '--others', '-z'], repoPath, { env });
  // Git lists nested repositories with a trailing slash. The checkout
  // preflight checks them directly, even when Git omits them here.
  const untracked = stdout.split('\0').filter((file) => file && !file.endsWith('/'));
  if (!untracked.length) return [];
  const spelling = await checkoutSpelling(repoPath);
  const { stdout: files } = await git(['ls-tree', '-r', '-t', '-z', tree], repoPath);
  const paths = new Map();
  for (const entry of files.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    paths.set(spelling(entry.slice(tab + 1)), entry.slice(0, tab));
  }
  const fileAncestor = (file) => {
    for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent)) {
      const entry = paths.get(spelling(parent));
      if (entry && !entry.startsWith('040000 ')) return parent;
    }
    return null;
  };
  const collisions = new Set();
  for (const file of untracked) {
    const entry = paths.get(spelling(file));
    if (entry && (!resuming || !await matchesCheckout(repoPath, file, entry))) collisions.add(conflictUnit(file));
    const parent = fileAncestor(file);
    if (parent) collisions.add(conflictUnit(parent));
  }
  return collisions;
}

// The live checkout hasn't changed. Copy it directly to keep untracked and ignored siblings and executable bits.
async function saveConflicts(repoPath, units) {
  const undeleted = [];
  let folder;
  // Git can report both a directory replaced by a file and edits to its children.
  // Saving the parent covers both, and the children may no longer be reachable.
  const roots = [...units].filter((unit) => {
    for (let parent = path.posix.dirname(unit); parent !== '.'; parent = path.posix.dirname(parent)) {
      if (units.has(parent)) return false;
    }
    return true;
  });
  for (const unit of roots) {
    const source = path.join(repoPath, unit);
    if (!await pathInfo(source)) {
      undeleted.push(unit);
      continue;
    }
    if (!folder) {
      const root = await gitPrivatePath(repoPath, CONFLICTS);
      await mkdir(root, { recursive: true, mode: 0o700 });
      folder = await mkdtemp(path.join(root, new Date().toISOString().replaceAll(':', '-') + '-'));
    }
    await cp(source, path.join(folder, unit), { recursive: true, verbatimSymlinks: true });
  }
  return undeleted;
}

// Git combines a skill deleted here with a file another device added to it, which leaves a folder without SKILL.md.
async function halfDeletedSkills(repoPath, remote, tree) {
  const { stdout } = await git([
    'diff', '--no-renames', '--diff-filter=D', '--name-only', '-z', remote, tree, '--', ':(glob)skills/*/SKILL.md',
  ], repoPath);
  const units = stdout.split('\0').filter(Boolean).map(conflictUnit);
  if (!units.length) return [];
  const [theirs, merged] = await Promise.all([remote, tree].map(async (revision) => (
    (await git(['--literal-pathspecs', 'ls-tree', '-r', '--name-only', '-z', revision, '--', ...units], repoPath)).stdout.split('\0')
  )));
  // A folder that only holds this device's own files is not the other device's skill.
  const shared = new Set(theirs);
  return merged.filter((file) => file && shared.has(file)).map(conflictUnit);
}

// Only the disposable checkout sees conflict markers or a paused rebase. A killed replay can simply start over.
async function replay(repoPath, scratch, { head, remote, base, original, working, units, resolvable, resolveConflicts, env }) {
  const start = base === head ? remote : head;
  await git(['worktree', 'add', '--quiet', '--detach', scratch, start], repoPath);
  async function restoreWinners(relocated = []) {
    if (!units.size) return;
    const paths = [...units, ...relocated];
    // A directory can have a conflicting file at its own name in the index.
    // Clear the index first and discard leftovers only in the private checkout.
    await git(['--literal-pathspecs', 'rm', '--cached', '--quiet', '--force', '-r', '--ignore-unmatch', '--', ...paths], scratch);
    await git(['--literal-pathspecs', 'clean', '-qfdx', '--', ...paths], scratch);
    const { stdout } = await git(['--literal-pathspecs', 'ls-tree', '--name-only', '-z', remote, '--', ...paths], scratch);
    if (stdout) {
      await git(['--literal-pathspecs', 'checkout', '--quiet', remote, '--', ...stdout.split('\0').filter(Boolean)], scratch);
    }
  }
  async function settle(error) {
    const conflicts = await conflictedPaths(scratch);
    if (!conflicts.length) throw error;
    const mergeable = conflicts.filter(resolvable);
    const relocated = [];
    for (const file of conflicts) {
      if (resolvable(file)) continue;
      // Git's ort strategy relocates a file obstructing a directory to name~HEAD or name~<commit>.
      const directory = file.replace(/~(?:HEAD|[a-f0-9]{4,}(?: .*)?)$/, '');
      if (directory !== file && (await pathInfo(path.join(scratch, directory)))?.isDirectory()) {
        relocated.push(file);
        units.add(conflictUnit(directory));
      } else units.add(conflictUnit(file));
    }
    await restoreWinners(relocated);
    if (mergeable.length) {
      if (!await resolveConflicts(mergeable, scratch)) throw error;
      await git(['--literal-pathspecs', 'add', '--', ...mergeable], scratch);
    }
  }
  try {
    if (base !== head) {
      const rebase = ['--quiet', ...KEEP_NAMES, remote];
      let args = rebase;
      let signing = true;
      while (true) {
        const failure = await rebaseGit(args, scratch).then(() => null, (error) => error);
        if (!failure) break;
        if (!await rebaseInProgress(scratch)) throw failure;
        if (signing && !(await conflictedPaths(scratch)).length && await signsCommits(scratch)) {
          signing = false;
          await rebaseGit(['--abort'], scratch);
          args = ['--no-gpg-sign', ...rebase];
          continue;
        }
        await settle(failure);
        args = ['--continue'];
      }
    }
    const rebased = await revision(scratch, 'HEAD');
    if (working !== original) {
      const { stdout } = await git(['commit-tree', working, '-p', head, '-m', 'Local changes before sync'], repoPath);
      await git(['cherry-pick', '--no-commit', ...KEEP_NAMES, stdout.trim()], scratch).catch(settle);
    }
    // Later local commits may have changed a sibling of a losing file.
    await restoreWinners();
    let tree = (await git(['write-tree'], scratch)).stdout.trim();
    // A local commit may have stopped tracking a file that still exists upstream.
    const previous = units.size;
    for (const unit of await ignoredCollisions(repoPath, tree, env)) units.add(unit);
    for (const unit of await halfDeletedSkills(repoPath, remote, tree)) units.add(unit);
    if (units.size !== previous) {
      await restoreWinners();
      tree = (await git(['write-tree'], scratch)).stdout.trim();
    }
    return { rebased, tree };
  } finally {
    await git(['worktree', 'remove', '--force', scratch], repoPath);
  }
}

// Have Git lock the branch and verify its old value before changing a single live file.
// EOF aborts a prepared ref transaction if this process dies during the checkout.
async function withBranchUpdate(repoPath, { head, rebased }, apply) {
  const child = spawn('git', ['update-ref', '--stdin', '-m', 'skillsync: pull'], {
    cwd: repoPath, env: { ...process.env, ...gitEnvironment() },
  });
  const done = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', (error) => { stderr += error.message; });
  child.stdin.write(`start\nupdate HEAD ${rebased} ${head}\nprepare\n`);
  let response = '';
  let prepared = false;
  let failure;
  for await (const chunk of child.stdout) {
    response += chunk;
    if (prepared || !response.includes('prepare: ok\n')) continue;
    prepared = true;
    try {
      await apply();
      child.stdin.end('commit\n');
    } catch (error) {
      failure = error;
      child.stdin.end('abort\n');
    }
  }
  const [code] = await done;
  if (failure) throw failure;
  if (code !== 0 || !response.includes('commit: ok\n')) throw new Error(`Git could not update HEAD: ${stderr.trim() || response}`);
}

const checkoutJournal = (repoPath) => gitPrivatePath(repoPath, 'pulls', 'checkout.json');

async function publishCheckout(repoPath, plan, env, { units = new Set(), beforeWrite } = {}) {
  const { staged, working, tree, nextIndex } = plan;
  let undeleted;
  await withBranchUpdate(repoPath, plan, async () => {
    const current = (await git(['write-tree'], repoPath)).stdout.trim();
    if (current !== staged && (beforeWrite || current !== nextIndex)) {
      throw new Error('The vault index changed during sync. Check your staged changes before retrying.');
    }
    const finish = async () => {
      if (current !== nextIndex) await git(['read-tree', '--reset', nextIndex], repoPath);
    };
    // Any difference from the incoming files is a later edit. It stays for the next commit.
    if (plan.written) return finish();
    // Two-tree checkout carries forward unrelated edits and refuses to overwrite a third version.
    await git(['read-tree', '-n', '-m', '-u', working, tree], repoPath, { env });
    await checkCheckoutPaths(repoPath, plan, env, units);
    // Git can overwrite ignored files without warning. Check under the branch lock,
    // including when a previous checkout stopped and new files appeared before recovery.
    for (const unit of await ignoredCollisions(repoPath, tree, env, !beforeWrite)) units.add(unit);
    undeleted = await saveConflicts(repoPath, units);
    await beforeWrite?.();
    await git(['read-tree', '-m', '-u', working, tree], repoPath, { env });
    await flushFiles(repoPath, await listedPaths(repoPath, 'diff-tree', '-r', '--no-renames', '--name-only', working, tree));
    await writePrivateJson(await checkoutJournal(repoPath), { ...plan, written: true });
    await finish();
  });
  return undeleted;
}

async function treeChanges(repoPath, args, env) {
  const { stdout } = await git([...args, '--raw', '--no-renames', '--no-abbrev', '-z'], repoPath, { env });
  const entries = stdout.split('\0');
  const changes = new Map();
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const [oldMode, mode, oldBlob, blob] = entries[i].slice(1).split(' ');
    changes.set(entries[i + 1], { oldMode, mode, oldBlob, blob });
  }
  return changes;
}

async function isCutShort(repoPath, file, info, { mode, blob }) {
  if (!info.isFile() || mode === '000000') return false;
  const chunks = [];
  await git(['cat-file', '--filters', `--path=${file}`, blob], repoPath, { onStdout: (chunk) => chunks.push(chunk) });
  const content = await readFile(path.join(repoPath, file));
  return Buffer.concat(chunks).subarray(0, content.length).equals(content);
}

// Git refuses to replace a file that changed since the checkout stopped. It removes a file before it writes the new
// version, so a crash or a full disk can leave the file missing or cut short. Such a piece holds nothing the incoming
// version lacks. Anything else is an edit, possibly to the old version, so save it like any other conflict.
async function clearCheckoutPaths(repoPath, { working, tree }, env) {
  const incoming = await treeChanges(repoPath, ['diff-tree', '-r', working, tree]);
  const replaced = [];
  const edited = new Set();
  for (const [file, { oldMode, oldBlob, blob }] of await treeChanges(repoPath, ['diff-index', '--cached', working], env)) {
    const next = incoming.get(file);
    if (!next || next.blob === blob || !/^(?:000|100|120)/.test(next.mode)) continue;
    const info = statOf(path.join(repoPath, file));
    if (info?.isDirectory()) continue;
    if (info && !await isCutShort(repoPath, file, info, next)) edited.add(conflictUnit(file));
    replaced.push([file, `${oldMode === '000000' ? 0 : oldMode} ${oldBlob}\t${file}\0`]);
  }
  if (!replaced.length) return;
  await saveConflicts(repoPath, edited);
  for (const [file] of replaced) if (statOf(path.join(repoPath, file))) await rm(path.join(repoPath, file));
  await git(['update-index', '-z', '--index-info'], repoPath, { env, input: replaced.map(([, entry]) => entry).join('') });
}

async function resumeCheckout(repoPath, journal) {
  const plan = await readJson(journal, null);
  if (!plan) return;
  await assertNoGitConflicts(repoPath);
  for (const field of ['head', 'staged', 'working', 'rebased', 'nextIndex', 'tree']) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(plan[field])) throw new Error(`Invalid interrupted checkout record: ${journal}`);
  }
  if (await revision(repoPath, 'HEAD') !== plan.rebased) {
    const folder = await mkdtemp(path.join(path.dirname(journal), 'pull-'));
    const env = { GIT_INDEX_FILE: path.join(folder, 'index') };
    try {
      // Rebuild the private index from the interrupted checkout. Files already at their
      // destination need no work.
      await git(['read-tree', plan.working], repoPath, { env });
      await stageAll(repoPath, { env });
      if (!plan.written) await clearCheckoutPaths(repoPath, plan, env);
      await publishCheckout(repoPath, plan, env);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
  await recordInventoryPublication(repoPath);
  await rm(journal);
}

async function incorporateRemote(repoPath, { head, remote, resolvable, resolveConflicts }) {
  const base = (await git(['merge-base', head, remote], repoPath).catch((error) => {
    if (!error.message.includes('failed (1)')) throw error;
    throw new Error(`The vault at ${repoPath} shares no history with its GitHub repository, so SkillSync cannot combine them. `
      + 'Move that folder somewhere safe, run skillsync connect again, then add back any skills that only it has.', { cause: error });
  })).stdout.trim();
  if (base === remote) return [];
  const root = await gitPrivatePath(repoPath, 'pulls');
  await mkdir(root, { recursive: true, mode: 0o700 });
  // A Git subprocess can outlive a killed sync. Give it time to exit before clearing its private checkout.
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^pull-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const previous = path.join(root, entry.name);
    if (Date.now() - (await pathInfo(previous)).mtimeMs < ORPHANED_PULL_MS) continue;
    const scratch = path.join(await realpath(previous), 'vault');
    const { stdout } = await git(['worktree', 'list', '--porcelain', '-z'], repoPath);
    // Git refuses to remove a checkout that a kill left half-made, unless its folder is already gone.
    await rm(scratch, { recursive: true, force: true });
    if (stdout.split('\0').includes('worktree ' + scratch)) {
      // Git keeps a new checkout locked until it is complete. Only the second --force lifts that lock.
      await git(['worktree', 'remove', '--force', '--force', scratch], repoPath);
    }
    await rm(previous, { recursive: true, force: true });
  }
  const folder = await mkdtemp(path.join(root, 'pull-'));
  const env = { GIT_INDEX_FILE: path.join(folder, 'index') };
  try {
    // Snapshot the worktree in a separate index. Nothing becomes staged in the live vault.
    const staged = (await git(['write-tree'], repoPath)).stdout.trim();
    // Copying the index would give it a newer timestamp and could hide same-size edits from Git.
    await git(['read-tree', staged], repoPath, { env });
    await stageAll(repoPath, { env });
    const working = (await git(['write-tree'], repoPath, { env })).stdout.trim();
    const original = await revision(repoPath, head + '^{tree}');
    await assertDiskHoldsTree(repoPath, remote);
    const fastForward = base === head && original === working;
    const units = new Set();
    const { rebased, tree } = fastForward
      ? { rebased: remote, tree: await revision(repoPath, remote + '^{tree}') }
      : await replay(repoPath, path.join(folder, 'vault'), {
        head, remote, base, original, working, units, resolvable, resolveConflicts, env,
      });
    if (!fastForward) await assertDiskHoldsTree(repoPath, tree);
    const paths = async (from, to) => (await git(['diff', '--no-renames', '--name-only', '-z', from, to], repoPath))
      .stdout.split('\0').filter(Boolean);
    const changed = new Set(staged === original ? [] : await paths(original, staged));
    // Prepare the new index separately so the live index only ever sees the complete result.
    let nextIndex = await revision(repoPath, rebased + '^{tree}');
    if (changed.size) {
      // A pathspec for a deleted file can also select every untracked child of its
      // replacement directory. Apply exact index entries, removing old names first.
      const { stdout } = await git(['diff-tree', '-r', '--raw', '--no-renames', '--no-abbrev', '-z', rebased, tree], repoPath);
      const entries = stdout.split('\0');
      const removals = [];
      const updates = [];
      for (let i = 0; i + 1 < entries.length; i += 2) {
        const file = entries[i + 1];
        if (!changed.has(file)) continue;
        const [, mode, , oid] = entries[i].split(' ');
        if (mode === '000000') removals.push(`0 ${oid}\t${file}\0`);
        else updates.push(`${mode} ${oid}\t${file}\0`);
      }
      if (removals.length || updates.length) {
        const index = { GIT_INDEX_FILE: path.join(folder, 'staged') };
        await git(['read-tree', rebased], repoPath, { env: index });
        await git(['update-index', '-z', '--index-info'], repoPath, {
          env: index, input: removals.join('') + updates.join(''),
        });
        nextIndex = (await git(['write-tree'], repoPath, { env: index })).stdout.trim();
      }
    }
    const plan = { head, staged, working, rebased, nextIndex, tree };
    const journal = await checkoutJournal(repoPath);
    const beforeWrite = async () => {
      // Retain the index version when a file has both staged and unstaged edits.
      if (changed.size && staged !== working && (await paths(staged, working)).some((file) => changed.has(file))) {
        const { stdout } = await git(['stash', 'create'], repoPath);
        if (stdout.trim()) await git(['stash', 'store', '-m', 'autostash', stdout.trim()], repoPath);
      }
      await writePrivateJson(journal, plan);
    };
    const undeleted = await publishCheckout(repoPath, plan, env, { units, beforeWrite });
    await rm(journal);
    return undeleted;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export async function pullRebase(repoPath, { beforePull, resolvable = () => false, resolveConflicts } = {}) {
  if (!await isGitRepo(repoPath)) return [];
  return withVaultReferences(repoPath, async () => {
    await assertNoGitOperation(repoPath);
    await beginInventoryUpdate(repoPath);
    let failure;
    try {
      const head = (await git(['rev-parse', '--revs-only', 'HEAD'], repoPath)).stdout.trim() || null;
      if (beforePull) await beforePull(head);
      if (!head) {
        await networkGit(['pull', '--rebase', '--autostash'], repoPath);
        return [];
      }
      await networkGit(['fetch', '--quiet'], repoPath);
      const remote = await upstreamCommit(repoPath);
      if (remote === head) return [];
      return await incorporateRemote(repoPath, { head, remote, resolvable, resolveConflicts });
    } catch (error) {
      failure = error;
      throw error;
    } finally {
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
  await assertNoGitOperation(repoPath);
}

// Current pulls run in a private worktree. A stale record from an older release cannot
// prove who started a rebase in the live checkout, even if both started at the same commit.
export async function finishInterruptedPull(repoPath, resolveConflicts) {
  const journal = await checkoutJournal(repoPath);
  if (journal && await pathInfo(journal)) await withVaultReferences(repoPath, () => {});
  await assertNoGitConflicts(repoPath).catch(async (error) => {
    await withVaultReferences(repoPath, async () => {
      if (await gitOperationInProgress(repoPath)) throw error;
      const paths = await conflictedPaths(repoPath);
      if (!paths.length || !await resolveConflicts(paths)) throw error;
      await git(['--literal-pathspecs', 'add', '--', ...paths], repoPath);
    });
  });
}

// Checkout writes the index even when the files go to a temporary worktree.
// Expected deletions are safe to undo. Any other staged difference could be the only copy of a draft.
export async function restoreUpstreamPaths(repoPath, paths, workTree) {
  if (!paths.length) return;
  for (let i = 0; i < paths.length; i += 128) {
    const { stdout } = await git([
      '--literal-pathspecs', 'diff', '--cached', '--no-renames', '--diff-filter=d',
      '--name-only', '-z', '@{u}', '--', ...paths.slice(i, i + 128),
    ], repoPath);
    if (stdout) throw new Error(`Save the staged changes to ${stdout.split('\0')[0]} before retrying sync.`);
  }
  await git([
    '--literal-pathspecs', 'checkout', '@{u}', '--pathspec-from-file=-', '--pathspec-file-nul',
  ], repoPath, {
    env: workTree ? { GIT_WORK_TREE: workTree } : undefined,
    input: `${paths.join('\0')}\0`,
  });
}

async function followedBranch(repoPath) {
  const branch = (await git(['symbolic-ref', 'HEAD'], repoPath)).stdout.trim();
  const { stdout } = await git([
    'for-each-ref', '--format=%(upstream:remotename) %(upstream:remoteref)', branch,
  ], repoPath);
  const [remote, ref] = stdout.trim().split(' ');
  return { branch, remote, ref };
}

/** Whether GitHub has a commit that the last fetch did not. Much cheaper than a sync. */
export async function hasRemoteNews(repoPath) {
  const [{ remote, ref }, known] = await Promise.all([followedBranch(repoPath), upstreamCommit(repoPath)]);
  const { stdout } = await networkGit(['ls-remote', '--exit-code', remote, ref], repoPath);
  return stdout.split('\t')[0] !== known;
}

/**
 * Describes the uncommitted files and the commit they are based on, or returns null when there are none.
 * It leaves the index alone, so it never holds up another Git command.
 */
export async function uncommittedEdits(repoPath) {
  const { stdout } = await git([
    '--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all',
  ], repoPath);
  return stdout.split('\0').some((entry) => entry && !entry.startsWith('# ')) ? stdout : null;
}

/**
 * Pushes the current branch to the branch it pulls from. A plain `git push` follows settings such as
 * remote.pushDefault, which can send private skills to another repository. `commit` is the checked commit to publish,
 * in case the checkout moved on since. `initial` publishes a new vault's main branch.
 */
export async function push(repoPath, { commit, initial = false } = {}) {
  if (!await isGitRepo(repoPath)) return;
  const { branch, remote, ref } = await followedBranch(repoPath);
  const canPublishMain = async () => branch === 'refs/heads/main'
    || !(await git(['for-each-ref', 'refs/remotes/origin/main'], repoPath)).stdout;
  if (!remote && initial && await canPublishMain()) {
    await networkGit(['push', '--set-upstream', 'origin', `${branch}:refs/heads/main`], repoPath);
    return;
  }
  // `connect` verified origin. A branch can also follow another repository, or a branch on this device.
  const remotes = (await git(['remote'], repoPath)).stdout.trim().split('\n');
  if (!remote || remote === '.' || (remote !== 'origin' && remotes.length > 1)) {
    throw new Error(`Branch ${branch.replace('refs/heads/', '')} in ${repoPath} does not follow a branch of the vault's origin repository, so SkillSync did not push it. Switch to the vault's branch, or choose one with git branch --set-upstream-to, then sync again.`);
  }
  await networkGit(['push', remote, `${commit ?? branch}:${ref}`], repoPath);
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
    await push(repoPath, { commit: (await beforePush?.())?.head });
    return { pushed: true, rebased: false };
  } catch (error) {
    if (!isPushRejectedBecauseRemoteHasWork(error)) throw error;
    await pull();
    await push(repoPath, { commit: (await beforePush?.())?.head });
    return { pushed: true, rebased: true };
  }
}

export async function hasLocalCommitsToPush(repoPath) {
  if (!await isGitRepo(repoPath)) return false;
  try {
    const { stdout } = await git(['rev-list', '--max-count=1', '@{u}..HEAD'], repoPath);
    return Boolean(stdout.trim());
  } catch (error) {
    // Only a successful comparison can authorize clearing pending cleanup.
    throw new Error(`Cannot check for unpushed commits in ${repoPath}. Check the branch's upstream and retry sync.\n${error.message}`, { cause: error });
  }
}

async function hasChanges(repoPath) {
  // Match what git add -A will stage even when the user hides untracked files in status.
  const { stdout } = await git(['status', '--porcelain', '--untracked-files=normal'], repoPath);
  return Boolean(stdout);
}

export async function commitAllIfChanged(repoPath, message, { beforeStage } = {}) {
  if (!await isGitRepo(repoPath)) return false;
  return withMatrixPublication(repoPath, async () => {
    const staged = await withVaultReferences(repoPath, async () => {
      // Unmerged files always appear in the status, so a clean one leaves only paused operations to rule out.
      if (!await hasChanges(repoPath)) {
        await assertNoGitOperation(repoPath);
        return false;
      }
      if (beforeStage) await beforeStage();
      await assertNoGitConflicts(repoPath);
      await flushFiles(repoPath, await assertPushableFiles(repoPath));
      await stageAll(repoPath);
      return hasChanges(repoPath);
    });
    if (!staged) return false;
    const commit = (...options) => git(['commit', ...options, '-m', message], repoPath);
    await commit().catch(async (error) => {
      // A background sync often cannot reach the signing key, and must not stop for it.
      if (!await signsCommits(repoPath)) throw error;
      await commit('--no-gpg-sign').catch(() => { throw error; });
    });
    return true;
  });
}
