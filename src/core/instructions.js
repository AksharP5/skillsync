import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';

import { blockedPathError, blockedPathHandler } from './blocked-paths.js';
import {
  configureGlobalInstructions,
  defaultDeviceId,
  initializeLocalPathState,
  listDevices,
  loadDevice,
  loadLocalDevice,
  setGlobalInstructionsProfile,
} from './device.js';
import {
  assertSafePathSegment,
  ensureDir,
  expandHome,
  pathInfo,
  readJson,
  readOptionalFile,
  removePath,
  writeAtomic,
  writePrivateJson,
  xdgConfigHome,
} from './fs.js';
import { commandExists, git, gitPrivatePath, withGitPathCache, withVaultReferences } from './git.js';
import { withDirectoryLease } from './lease.js';

// Keep profile creation, assignment, projection and pruning serialized in this vault.
async function withInstructionMutation(vaultPath, operation) {
  const root = await gitPrivatePath(vaultPath, 'instructions')
    || path.join(vaultPath, '.skillsync-local', 'instructions');
  return withDirectoryLease(root, { label: 'instructions update' }, operation);
}

function instructionMutation(operation) {
  return (options) => withInstructionMutation(options.vaultPath, () => operation(options));
}

// Commands run outside sync's cache and resolve the same private Git paths many times.
// The cache starts once the lease is held and ends with the call, so no cached path outlives a CLI prompt.
function instructionCommand(operation) {
  return instructionMutation((options) => withGitPathCache(() => operation(options)));
}

export const reconcileGlobalInstructionProviders = instructionMutation(reconcileProviders);
export const assignGlobalInstructionsProfile = instructionCommand(assignProfile);
export const selectGlobalInstructionsProfile = instructionCommand(selectProfile);
export const importGlobalInstructionsProfile = instructionCommand(importProfile);
export const forkGlobalInstructionsProfile = instructionCommand(forkProfile);
export const addGlobalInstructionsPath = instructionCommand(addPath);
export const removeGlobalInstructionsPath = instructionCommand(unlinkPath);
export const applyGlobalInstructions = instructionMutation(applyInstructions);
export const disableGlobalInstructions = instructionCommand(disableInstructions);
export const enableGlobalInstructions = instructionCommand(enableInstructions);

export function sweepUnusedGlobalInstructionProfiles(vaultPath) {
  return withInstructionMutation(vaultPath, () => sweepUnusedProfiles(vaultPath));
}

export const DEFAULT_GLOBAL_INSTRUCTIONS_PATH = '~/.codex/AGENTS.md';
export const DEFAULT_CLAUDE_INSTRUCTIONS_PATH = '~/.claude/CLAUDE.md';
export const DEFAULT_CURSOR_RULE_PATH = '~/.cursor/rules/skillsync.mdc';
export const LEGACY_GLOBAL_INSTRUCTIONS_PROFILE = 'shared';

export function globalInstructionProviderPaths(
  env = process.env,
  { includeClaude = false } = {},
) {
  const configHome = xdgConfigHome(env);
  const opencode = configHome
    ? path.join(configHome, 'opencode', 'AGENTS.md')
    : '~/.config/opencode/AGENTS.md';
  const providers = [
    { provider: 'codex', path: DEFAULT_GLOBAL_INSTRUCTIONS_PATH },
    { provider: 'cursor', path: DEFAULT_CURSOR_RULE_PATH },
    { provider: 'opencode', path: opencode },
    { provider: 'grok', path: '~/agent-data/AGENTS.md' },
  ];
  if (includeClaude) {
    providers.push({ provider: 'claude', path: DEFAULT_CLAUDE_INSTRUCTIONS_PATH });
  }
  return providers;
}

function profileId(profile) {
  return assertSafePathSegment(profile, 'Instruction profile');
}

export function instructionProfilePathError(relativePath) {
  if (relativePath !== `globals/agents/${LEGACY_GLOBAL_INSTRUCTIONS_PROFILE}.md`) return null;
  return `${relativePath} uses the reserved shared profile name. `
    + 'Rename it to another profile under globals/agents/, or move it to globals/AGENTS.md if that file does not exist.';
}

export function globalInstructionsVaultPath(
  vaultPath,
  profile = LEGACY_GLOBAL_INSTRUCTIONS_PROFILE,
) {
  const normalized = profileId(profile);
  if (normalized === LEGACY_GLOBAL_INSTRUCTIONS_PROFILE) {
    return path.join(vaultPath, 'globals', 'AGENTS.md');
  }
  return path.join(vaultPath, 'globals', 'agents', `${normalized}.md`);
}

function cursorRuleVaultPath(vaultPath, profile) {
  return path.join(vaultPath, 'globals', 'cursor', `${profileId(profile)}.mdc`);
}

export function isCursorRulePath(targetPath) {
  return path.basename(resolvedDestination(targetPath)) === 'skillsync.mdc';
}

function projectedInstructionsSource(vaultPath, profile, targetPath) {
  return isCursorRulePath(targetPath)
    ? cursorRuleVaultPath(vaultPath, profile)
    : globalInstructionsVaultPath(vaultPath, profile);
}

async function updateCursorRule(vaultPath, profile) {
  const destination = cursorRuleVaultPath(vaultPath, profile);
  const content = await projectedInstructionsContent(vaultPath, profile, DEFAULT_CURSOR_RULE_PATH);
  const current = await readOptionalFile(destination);
  if (current?.equals(content)) return;
  await writeAtomic(destination, content);
}

async function projectedInstructionsContent(vaultPath, profile, targetPath) {
  const content = await readFile(globalInstructionsVaultPath(vaultPath, profile));
  if (!isCursorRulePath(targetPath)) return content;
  return Buffer.concat([
    Buffer.from('---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n'),
    content,
  ]);
}

function contentHash(content) {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

export async function globalInstructionsHash(filePath) {
  return contentHash(await readFile(filePath));
}

function nullIfMissing(error) {
  if (error.code === 'ENOENT') return null;
  throw error;
}

function nullIfBrokenLink(error) {
  if (error.code === 'ENOTDIR' || error.code === 'ELOOP') return null;
  return nullIfMissing(error);
}

async function sameContents(left, right) {
  const contents = await Promise.all([
    readOptionalFile(left),
    readFile(right).catch(nullIfBrokenLink),
  ]);
  return Boolean(contents[0] && contents[1] && contents[0].equals(contents[1]));
}

function resolvedDestination(targetPath) {
  return path.resolve(expandHome(targetPath || DEFAULT_GLOBAL_INSTRUCTIONS_PATH));
}

async function canonicalDestination(targetPath) {
  const destination = resolvedDestination(targetPath);
  const parent = await realpath(path.dirname(destination)).catch(nullIfMissing);
  return parent ? path.join(parent, path.basename(destination)) : destination;
}

function isAscii(name) {
  return !/[^\x00-\x7F]/.test(name);
}

function possiblySameInstructionName(left, right) {
  return !isAscii(left) || !isAscii(right) || left.toLowerCase() === right.toLowerCase();
}

async function hasUniqueEntryIdentity(directory, entries, identity) {
  if (identity.ino <= 0n) return false;
  let found = false;
  for (const entry of entries) {
    const info = await pathInfo(path.join(directory, entry), { bigint: true });
    if (!info || info.dev !== identity.dev || info.ino !== identity.ino) continue;
    if (found) return false;
    found = true;
  }
  return found;
}

// Compare canonical parents without following the instruction links themselves.
async function sameInstructionEntry(left, right) {
  if (left === right) return true;
  const directory = path.dirname(left);
  if (directory !== path.dirname(right)) return false;
  const leftName = path.basename(left);
  const rightName = path.basename(right);
  const ascii = isAscii(leftName) && isAscii(rightName);
  const lowercaseName = ascii ? leftName.toLowerCase() : null;
  if (ascii && lowercaseName !== rightName.toLowerCase()) return false;

  const [first, second] = await Promise.all([left, right].map((file) => pathInfo(file, { bigint: true })));
  if (!first || !second || first.dev !== second.dev || first.ino !== second.ino) return false;

  // The filesystem decides which non-ASCII names reach an entry.
  if (!ascii && first.ino > 0n && first.nlink === 1n && second.nlink === 1n) return true;

  const entries = await readdir(directory);
  // Distinct directory entries can share an inode through hard links.
  if (entries.includes(leftName) && entries.includes(rightName)) return false;
  const candidates = ascii
    ? entries.filter((entry) => isAscii(entry) && entry.toLowerCase() === lowercaseName)
    : entries;
  if ((!ascii || candidates.length === 1) && await hasUniqueEntryIdentity(directory, candidates, first)) {
    return true;
  }
  throw new Error(`Cannot verify that these instruction paths reach the same entry: ${left} and ${right}`);
}

async function reachesInstructionEntry(destinations, canonical) {
  if (destinations.has(canonical)) return true;
  for (const destination of destinations) {
    if (await sameInstructionEntry(destination, canonical)) return true;
  }
  return false;
}

async function instructionPathsAt(paths, targetPath) {
  const destination = resolvedDestination(targetPath);
  const name = path.basename(destination);
  const matching = [];
  let canonical;
  for (const resolved of new Set(paths.map(resolvedDestination))) {
    if (resolved === destination) matching.push(resolved);
    else if (possiblySameInstructionName(path.basename(resolved), name)) {
      canonical ??= await canonicalDestination(destination);
      if (await sameInstructionEntry(await canonicalDestination(resolved), canonical)) matching.push(resolved);
    }
  }
  return matching;
}

function profileFromVaultPath(vaultPath, source) {
  const resolved = path.resolve(source);
  if (resolved === path.resolve(globalInstructionsVaultPath(vaultPath))) {
    return LEGACY_GLOBAL_INSTRUCTIONS_PROFILE;
  }
  const cursorDirectory = path.resolve(vaultPath, 'globals', 'cursor');
  if (path.dirname(resolved) === cursorDirectory && path.extname(resolved) === '.mdc') {
    return profileId(path.basename(resolved, '.mdc'));
  }
  const directory = path.resolve(vaultPath, 'globals', 'agents');
  if (path.dirname(resolved) !== directory || path.extname(resolved) !== '.md') return null;
  const profile = path.basename(resolved, '.md');
  return profileId(profile);
}

async function assertOutsideVaultProfiles(vaultPath, destination) {
  const [shared, named, cursor] = await Promise.all([
    canonicalDestination(globalInstructionsVaultPath(vaultPath)),
    canonicalDestination(globalInstructionsVaultPath(vaultPath, 'profile')),
    canonicalDestination(cursorRuleVaultPath(vaultPath, 'profile')),
  ]);
  const directory = path.dirname(destination);
  const extension = path.extname(destination);
  if (destination === shared
    || (directory === path.dirname(named) && extension === '.md')
    || (directory === path.dirname(cursor) && extension === '.mdc')) {
    throw new Error('Global instructions destination cannot be its vault profile file or another vault profile file');
  }
}

// Ownership follows only this link's own target, so a link to another managed link
// (such as CLAUDE.md -> AGENTS.md) is not mistaken for a profile link.
async function inspectInstructionLink(destination, vaultPath, selected) {
  const info = await pathInfo(destination);
  const result = { info, profile: null, link: null, matches: false };
  if (!info?.isSymbolicLink()) return result;
  const [link, parent, canonicalVault] = await Promise.all([
    readlink(destination),
    realpath(path.dirname(destination)),
    realpath(vaultPath).catch(nullIfMissing),
  ]);
  result.link = link;
  // The filesystem follows links in the folders before it applies "..", so ask it instead of collapsing them.
  const linked = path.isAbsolute(link) ? link : `${parent}${path.sep}${link}`;
  const directory = path.dirname(linked);
  // On macOS realpath can simplify a missing component followed by "..".
  // Require the kernel to traverse the original path before claiming the link.
  if (link.split(path.sep).includes('..') && !await stat(directory).catch(nullIfBrokenLink)) return result;
  const folder = await realpath(directory).catch(nullIfBrokenLink);
  if (!folder) return result;
  const target = path.join(folder, path.basename(linked));
  result.profile = profileFromVaultPath(canonicalVault || vaultPath, target);
  if (result.profile && result.profile === selected) {
    const source = projectedInstructionsSource(vaultPath, selected, destination);
    const [actual, expected] = await Promise.all([
      realpath(destination).catch(nullIfBrokenLink),
      realpath(source).catch(nullIfMissing),
    ]);
    result.matches = actual !== null && actual === expected;
  }
  return result;
}

export async function deviceHasClaude({
  commandExistsFn = commandExists,
} = {}) {
  return commandExistsFn('claude');
}

export async function unlinkableGlobalInstructionsPaths(paths) {
  const name = path.basename(DEFAULT_CLAUDE_INSTRUCTIONS_PATH);
  if (!paths.some((targetPath) => possiblySameInstructionName(path.basename(resolvedDestination(targetPath)), name))
    || !await deviceHasClaude()) return paths;
  const managed = new Set(await instructionPathsAt(paths, DEFAULT_CLAUDE_INSTRUCTIONS_PATH));
  return managed.size ? paths.filter((targetPath) => !managed.has(resolvedDestination(targetPath))) : paths;
}

export async function discoverGlobalInstructions({
  vaultPath,
  configuredPaths = [],
  env = process.env,
  providerPaths = globalInstructionProviderPaths(env),
}) {
  const candidates = [...providerPaths];
  for (const targetPath of configuredPaths) {
    const resolved = resolvedDestination(targetPath);
    if (candidates.some((candidate) => resolvedDestination(candidate.path) === resolved)) continue;
    candidates.push({ provider: 'custom', path: targetPath });
  }
  const discovered = [];
  for (const candidate of candidates) {
    const destination = resolvedDestination(candidate.path);
    const { info, profile } = await inspectInstructionLink(destination, vaultPath);
    discovered.push({
      ...candidate,
      destination,
      exists: Boolean(info),
      profile,
      hash: info ? await globalInstructionsHash(destination).catch(nullIfBrokenLink) : null,
    });
  }
  return discovered;
}

async function reconcileProviders({
  vaultPath,
  deviceId = defaultDeviceId(),
  claudePath = DEFAULT_CLAUDE_INSTRUCTIONS_PATH,
  commandExistsFn = commandExists,
}) {
  const device = await loadLocalDevice(vaultPath, deviceId);
  const agents = device.instructions.agents;
  if (!agents?.profile) {
    return { changed: false, claudeEnabled: false, conflicts: [] };
  }
  const claudeEnabled = await deviceHasClaude({ commandExistsFn });
  const destination = resolvedDestination(claudePath);
  const paths = agents.paths || [];
  const automaticPaths = agents.auto_paths || [];
  const linkedPath = paths.find((targetPath) => resolvedDestination(targetPath) === destination);
  const automaticPath = automaticPaths.find(
    (targetPath) => resolvedDestination(targetPath) === destination,
  );

  if (claudeEnabled && !linkedPath) {
    const source = (await requireProfile(vaultPath, agents.profile)).source;
    const { info, profile: owned } = await inspectInstructionLink(destination, vaultPath);
    if (info && !owned && !await sameContents(source, destination)) {
      return {
        changed: false,
        claudeEnabled: true,
        conflicts: [destination],
      };
    }
    const backup = info && !owned ? await backupPath(destination) : null;
    let provisionalLink;
    try {
      if (backup && !await sameContents(source, backup)) {
        throw new Error(`Claude instructions changed during automatic adoption: ${destination}`);
      }
      if (!info || backup) {
        provisionalLink = await createOwnedInstructionsSymlink(source, destination, { backup });
      }
      await configureGlobalInstructions({
        vaultPath,
        deviceId,
        targetPaths: [...paths, claudePath],
        automaticPaths: [...automaticPaths, claudePath],
        appliedProfile: agents.applied_profile,
      });
    } catch (error) {
      if (provisionalLink && !backup) {
        try {
          if ((await inspectInstructionLink(destination, vaultPath)).link === provisionalLink) await unlink(destination);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError],
            `${error.message}\nCould not remove the provisional Claude link at ${destination}: ${rollbackError.message}`);
        }
      }
      await restoreInstructionBackups(backup ? [{ destination, backup, provisionalLink }] : [], error);
    }
    return {
      changed: true,
      claudeEnabled: true,
      conflicts: [],
      backups: backup ? [backup] : [],
    };
  }

  if (!claudeEnabled && automaticPath) {
    const { profile, link } = await inspectInstructionLink(destination, vaultPath);
    if (profile) await unlink(destination);
    try {
      await configureGlobalInstructions({
        vaultPath,
        deviceId,
        targetPaths: paths.filter((targetPath) => resolvedDestination(targetPath) !== destination),
        automaticPaths: automaticPaths.filter(
          (targetPath) => resolvedDestination(targetPath) !== destination,
        ),
        appliedProfile: agents.applied_profile,
      });
    } catch (error) {
      try {
        if (profile) await symlink(link, destination, 'file');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError],
          `${error.message}\nCould not restore the Claude link at ${destination}: ${rollbackError.message}`);
      }
      throw error;
    }
    return {
      changed: true,
      claudeEnabled: false,
      conflicts: [],
      backups: [],
    };
  }

  return {
    changed: false,
    claudeEnabled,
    conflicts: [],
    backups: [],
  };
}

export function listGlobalInstructionProfiles(vaultPath) {
  return readInstructionProfiles(vaultPath);
}

async function readInstructionProfiles(vaultPath, retained = new Set()) {
  const profiles = [];
  const legacy = globalInstructionsVaultPath(vaultPath);
  if ((await pathInfo(legacy))?.isFile() && !retained.has(LEGACY_GLOBAL_INSTRUCTIONS_PROFILE)) {
    profiles.push({
      id: LEGACY_GLOBAL_INSTRUCTIONS_PROFILE,
      path: legacy,
      hash: await globalInstructionsHash(legacy),
    });
  }
  const directory = path.join(vaultPath, 'globals', 'agents');
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name) !== '.md') continue;
    const error = instructionProfilePathError(`globals/agents/${entry.name}`);
    if (error) throw new Error(error);
    const id = profileId(path.basename(entry.name, '.md'));
    if (retained.has(id)) continue;
    const profilePath = path.join(directory, entry.name);
    profiles.push({
      id,
      path: profilePath,
      hash: await globalInstructionsHash(profilePath),
    });
  }
  return profiles.sort((left, right) => left.id.localeCompare(right.id));
}

async function referencedInstructionProfiles(vaultPath) {
  const used = new Set();
  for (const device of await listDevices(vaultPath)) {
    const agents = device.instructions.agents;
    if (agents?.profile) used.add(agents.profile);
    if (agents?.applied_profile) used.add(agents.applied_profile);
  }
  return used;
}

export async function listUnusedGlobalInstructionProfiles(vaultPath) {
  const [profiles, used] = await Promise.all([
    listGlobalInstructionProfiles(vaultPath),
    referencedInstructionProfiles(vaultPath),
  ]);
  return profiles.filter((profile) => !used.has(profile.id));
}

async function readSweptProfiles(journal) {
  return (await readJson(journal, [])).map(profileId);
}

const SWEPT_PROFILES_FILE = 'swept-instruction-profiles.json';

async function sweepUnusedProfiles(vaultPath) {
  return withVaultReferences(vaultPath, async () => {
    const used = await referencedInstructionProfiles(vaultPath);
    const unused = await readInstructionProfiles(vaultPath, used);
    if (!unused.length) return [];
    const journal = await gitPrivatePath(vaultPath, SWEPT_PROFILES_FILE);
    if (journal) {
      // CLI mutations can sweep before sync, and either command can stop before publishing.
      const swept = await readSweptProfiles(journal);
      await writePrivateJson(journal, [...new Set([...swept, ...unused.map(({ id }) => id)])].sort());
    }
    for (const profile of unused) {
      await removePath(cursorRuleVaultPath(vaultPath, profile.id));
      await removePath(profile.path);
    }
    return unused.map((profile) => profile.id);
  });
}

export async function restoreReferencedSweptInstructionProfiles({ vaultPath }) {
  const journal = await gitPrivatePath(vaultPath, SWEPT_PROFILES_FILE);
  if (!journal || !await pathInfo(journal)) return [];
  return withInstructionMutation(vaultPath, () => withVaultReferences(vaultPath, async () => {
    const swept = await readSweptProfiles(journal);
    if (!swept.length) return [];
    const used = await referencedInstructionProfiles(vaultPath);
    const { stdout } = await git([
      'ls-tree', '-r', '--name-only', '-z', '@{u}', '--',
      'globals/AGENTS.md', 'globals/agents', 'globals/cursor',
    ], vaultPath);
    const upstream = new Set(stdout.split('\0'));
    const pending = [];
    const restored = [];
    const missing = [];
    for (const profile of swept) {
      const source = globalInstructionsVaultPath('', profile).split(path.sep).join('/');
      if (!upstream.has(source)) continue;
      if (!used.has(profile)) {
        pending.push(profile);
        continue;
      }
      const cursor = cursorRuleVaultPath('', profile).split(path.sep).join('/');
      const before = missing.length;
      for (const file of [source, cursor]) {
        if (!upstream.has(file)) continue;
        const info = await pathInfo(path.join(vaultPath, file));
        if (info && !info.isFile()) throw new Error(`Cannot restore ${file}. Move the existing path aside and retry sync.`);
        if (!info) missing.push(file);
      }
      if (missing.length > before) restored.push(profile);
    }
    // Checkout writes the index too. A missing file can still have a staged draft.
    for (let i = 0; i < missing.length; i += 128) {
      const files = missing.slice(i, i + 128);
      const { stdout: staged } = await git([
        '--literal-pathspecs', 'diff', '--cached', '--no-renames', '--diff-filter=d',
        '--name-only', '-z', '@{u}', '--', ...files,
      ], vaultPath);
      if (staged) throw new Error(`Save the staged changes to ${staged.split('\0')[0]} before retrying sync.`);
      await git(['--literal-pathspecs', 'checkout', '@{u}', '--', ...files], vaultPath);
    }
    if (pending.length) await writePrivateJson(journal, pending);
    else await rm(journal, { force: true });
    return restored;
  }));
}

export async function inspectGlobalInstructions({
  vaultPath,
  profile = LEGACY_GLOBAL_INSTRUCTIONS_PROFILE,
  targetPath = DEFAULT_GLOBAL_INSTRUCTIONS_PATH,
}) {
  const source = globalInstructionsVaultPath(vaultPath, profile);
  const destination = resolvedDestination(targetPath);
  const [sourceInfo, link] = await Promise.all([
    pathInfo(source),
    inspectInstructionLink(destination, vaultPath, profile),
  ]);
  const [content, localContent] = await Promise.all([
    sourceInfo?.isFile() ? projectedInstructionsContent(vaultPath, profile, targetPath) : null,
    link.info ? readFile(destination).catch(nullIfBrokenLink) : null,
  ]);
  return {
    profile,
    source,
    destination,
    canonicalExists: Boolean(sourceInfo?.isFile()),
    destinationExists: Boolean(link.info),
    destinationOwned: link.matches,
    destinationProfile: link.profile,
    sameContents: Boolean(content && localContent && content.equals(localContent)),
  };
}

// Leaves the original in place, so an interruption before its replacement loses nothing.
async function copyInstructions(destination, backup) {
  const info = await lstat(destination);
  if (info.isSymbolicLink()) {
    await symlink(await readlink(destination), backup);
    return;
  }
  if (!info.isFile()) throw new Error(`Cannot back up non-regular instructions: ${destination}`);
  // A hard link would let an in-place editor save change the backup too.
  await copyFile(destination, backup, constants.COPYFILE_EXCL);
}

async function sameInstructionFile(left, right) {
  const [first, second] = await Promise.all([pathInfo(left), pathInfo(right)]);
  if (!first || !second || first.isSymbolicLink() !== second.isSymbolicLink()) return false;
  if (first.isSymbolicLink()) return await readlink(left) === await readlink(right);
  if (!first.isFile() || !second.isFile()) return false;
  return sameContents(left, right);
}

async function backupPath(destination) {
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '');
  const marker = `.skillsync-backup-${timestamp}`;
  const backUpTo = async (base) => {
    let candidate = base;
    let suffix = 1;
    while (await pathInfo(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    await copyInstructions(destination, candidate);
    return candidate;
  };
  try {
    return await backUpTo(`${destination}${marker}`);
  } catch (error) {
    if (error.code !== 'ENAMETOOLONG') throw error;
    return backUpTo(path.join(path.dirname(destination), `instructions${marker}`));
  }
}

async function createOwnedInstructionsSymlink(source, destination, { backup, previousLink } = {}) {
  await ensureDir(path.dirname(destination));
  const [parent, target] = await Promise.all([
    realpath(path.dirname(destination)),
    realpath(source),
  ]);
  const relative = path.relative(parent, target);
  if (!backup && !previousLink) {
    await symlink(relative, destination, 'file');
    return relative;
  }
  const temporary = path.join(parent, `.skillsync-link-${randomUUID()}`);
  await symlink(relative, temporary, 'file');
  try {
    // Check for editor saves after making the backup, just before replacement.
    const unchanged = backup
      ? await sameInstructionFile(destination, backup)
      : await readlink(destination) === previousLink;
    if (!unchanged) throw new Error(`Global instructions changed while linking: ${destination}`);
    await rename(temporary, destination);
    return relative;
  } finally {
    await removePath(temporary);
  }
}

async function preserveUnmanagedDestinations(vaultPath, targetPaths) {
  const unmanaged = new Map();
  for (const targetPath of targetPaths) {
    const destination = resolvedDestination(targetPath);
    const { info, profile } = await inspectInstructionLink(destination, vaultPath);
    if (!info || profile) continue;
    if (info.isDirectory()) {
      throw new Error(`Global instructions destination is a directory: ${destination}`);
    }
    unmanaged.set(await canonicalDestination(destination), destination);
  }
  const backups = [];
  try {
    for (const [canonical, destination] of unmanaged) {
      const backup = await backupPath(destination);
      backups.push({ canonical, destination, backup });
    }
  } catch (error) {
    await restoreInstructionBackups(backups, error);
  }
  return backups;
}

async function restoreInstructionBackups(backups, error) {
  const rollbackErrors = [];
  const retained = [];
  for (const { destination, backup, provisionalLink } of [...backups].reverse()) {
    try {
      if (await sameInstructionFile(destination, backup)) {
        await unlink(backup);
        continue;
      }
      // Only undo a provisional Claude link. Keep a configured link or a file saved during setup.
      const current = await pathInfo(destination);
      const provisional = provisionalLink && current?.isSymbolicLink() && await readlink(destination) === provisionalLink;
      if (current && !provisional) {
        retained.unshift(`Preserved previous local path: ${backup}`);
        continue;
      }
      await rename(backup, destination);
    } catch (rollbackError) {
      rollbackErrors.push(new Error(
        `Could not restore ${destination}; backup retained at ${backup}: ${rollbackError.message}`,
        { cause: rollbackError },
      ));
    }
  }
  const message = [error.message, ...retained].join('\n');
  if (rollbackErrors.length) {
    throw new AggregateError([error, ...rollbackErrors],
      `${message}\nInstruction backup rollback also failed: ${rollbackErrors.map((failure) => failure.message).join('; ')}`,
      retained.length ? { cause: error } : undefined);
  }
  if (retained.length) throw new Error(message, { cause: error });
  throw error;
}

async function requireProfile(vaultPath, profile) {
  const normalized = profileId(profile);
  const source = globalInstructionsVaultPath(vaultPath, normalized);
  if (!(await pathInfo(source))?.isFile()) {
    throw new Error(`Unknown global instructions profile: ${normalized}`);
  }
  return { profile: normalized, source };
}

async function assignProfile({
  vaultPath,
  deviceId = defaultDeviceId(),
  profile,
}) {
  const selected = await requireProfile(vaultPath, profile);
  const device = await loadDevice(vaultPath, deviceId);
  if ((device.instructions.version || 0) < 1) {
    throw new Error(`${deviceId} must sync with a profile-capable SkillSync version first`);
  }
  await setGlobalInstructionsProfile({
    vaultPath,
    deviceId,
    profile: selected.profile,
  });
  return selected;
}

async function selectProfile({
  vaultPath,
  deviceId = defaultDeviceId(),
  profile,
  targetPaths,
  // The files the command names. Any other file with local edits stays, and the next sync reports it.
  replacePaths = targetPaths,
}) {
  const selected = await requireProfile(vaultPath, profile);
  await initializeLocalPathState({ vaultPath, deviceId });
  const device = await loadLocalDevice(vaultPath, deviceId);
  const agents = device.instructions.agents;
  const configured = agents?.paths || [];
  // While Claude Code is installed, CLAUDE.md follows the selected profile even when other paths are given.
  const claude = resolvedDestination(DEFAULT_CLAUDE_INSTRUCTIONS_PATH);
  const requested = targetPaths?.length ? targetPaths : configured;
  const resolved = [...new Set((requested.length ? requested : [DEFAULT_GLOBAL_INSTRUCTIONS_PATH]).map(resolvedDestination))];
  const omitted = configured.filter((targetPath) => !resolved.includes(resolvedDestination(targetPath)));
  // A directory that cannot be listed cannot prove an alias, so its paths stay distinct as before.
  const unlessUnlistable = (fallback) => (error) => {
    if (error.code === 'EACCES' || error.code === 'EPERM') return fallback;
    throw error;
  };
  // Replacing a configured file with another casing of its name keeps the saved name, which decides its projection.
  const configuredSpelling = async (destination) => {
    if (!omitted.length || configured.some((targetPath) => resolvedDestination(targetPath) === destination)) return destination;
    const matching = await instructionPathsAt(omitted, destination).catch(unlessUnlistable([]));
    return matching.find((match) => path.basename(match) !== path.basename(destination)) ?? destination;
  };
  const spelled = await Promise.all(resolved.map(configuredSpelling));
  const paths = [...new Set(spelled)];
  const replaceable = new Set((replacePaths ?? resolved).map(resolvedDestination));
  if (targetPaths?.length && !paths.includes(claude)
    && configured.some((targetPath) => resolvedDestination(targetPath) === claude)
    && await deviceHasClaude()) paths.push(claude);
  for (const parent of paths) {
    const nested = paths.find((child) => child.startsWith(parent + path.sep));
    if (nested) throw new Error(`Cannot link global instructions at ${parent}, because it is the folder that holds ${nested}`);
  }
  const destinations = new Set(await Promise.all(paths.map(canonicalDestination)));
  for (const destination of destinations) {
    await assertOutsideVaultProfiles(vaultPath, destination);
  }
  const removed = [];
  for (const targetPath of omitted) {
    const canonical = await canonicalDestination(targetPath);
    if (await reachesInstructionEntry(destinations, canonical).catch(unlessUnlistable(false))) continue;
    const destination = resolvedDestination(targetPath);
    const { profile: owned } = await inspectInstructionLink(destination, vaultPath);
    if (!owned) continue;
    removed.push({ destination, content: await projectedInstructionsContent(vaultPath, owned, targetPath) });
  }
  const backups = await preserveUnmanagedDestinations(vaultPath,
    spelled.filter((_, index) => replaceable.has(resolved[index])));
  try {
    for (const { destination, content } of removed) {
      await writeAtomic(destination, content);
    }
    await setGlobalInstructionsProfile({
      vaultPath,
      deviceId,
      profile: selected.profile,
    });
    await configureGlobalInstructions({
      vaultPath,
      deviceId,
      targetPaths: paths,
      automaticPaths: (agents?.auto_paths || []).map(resolvedDestination),
      appliedProfile: agents?.applied_profile,
    });
    await applyInstructions({
      vaultPath, deviceId, skipBlockedPaths: true,
      backupsByPath: new Map(backups.map(({ canonical, backup }) => [canonical, backup])),
    });
  } catch (error) {
    await restoreInstructionBackups(backups, error);
  }
  return {
    ...selected,
    paths,
    backups,
  };
}

async function importProfile({
  vaultPath,
  deviceId = defaultDeviceId(),
  profile = deviceId,
  sourcePath = DEFAULT_GLOBAL_INSTRUCTIONS_PATH,
  targetPaths,
  separate = false,
}) {
  if (isCursorRulePath(sourcePath)) {
    throw new Error('Import an AGENTS.md file, not the generated Cursor rule');
  }
  const source = resolvedDestination(sourcePath);
  if (!(await pathInfo(source))) {
    throw new Error(`Cannot import missing local instructions: ${source}`);
  }
  const content = await readFile(source);
  const requested = profileId(profile);
  const requestedPath = globalInstructionsVaultPath(vaultPath, requested);
  const requestedInfo = await pathInfo(requestedPath);
  if (requestedInfo && !(await readOptionalFile(requestedPath))?.equals(content)) {
    throw new Error(`Instruction profile already exists with different content: ${requested}`);
  }

  let selected = requested;
  if (!separate && !requestedInfo) {
    const hash = contentHash(content);
    for (const candidate of await listGlobalInstructionProfiles(vaultPath)) {
      if (candidate.hash === hash && (await readOptionalFile(candidate.path))?.equals(content)) {
        selected = candidate.id;
        break;
      }
    }
  }
  const selectedPath = globalInstructionsVaultPath(vaultPath, selected);
  if (!(await pathInfo(selectedPath))) {
    await writeAtomic(selectedPath, content);
  }
  const paths = targetPaths?.length ? targetPaths : [sourcePath];
  const result = await selectProfile({
    vaultPath,
    deviceId,
    profile: selected,
    targetPaths: paths,
  });
  return {
    ...result,
    importedFrom: source,
    deduplicated: selected !== requested,
  };
}

async function forkProfile({
  vaultPath,
  deviceId = defaultDeviceId(),
  profile,
}) {
  const device = await loadLocalDevice(vaultPath, deviceId);
  const current = device.instructions.agents?.profile;
  if (!current) throw new Error(`${deviceId} is not using a global instructions profile`);
  const source = (await requireProfile(vaultPath, current)).source;
  const next = profileId(profile || deviceId);
  const destination = globalInstructionsVaultPath(vaultPath, next);
  if (await pathInfo(destination)) {
    throw new Error(`Instruction profile already exists: ${next}`);
  }
  await writeAtomic(destination, await readFile(source));
  try {
    return await selectProfile({
      vaultPath,
      deviceId,
      profile: next,
      replacePaths: [],
    });
  } catch (error) {
    const recovery = `Profile ${next} is retained at ${destination}. After repairing the error, select this profile with skillsync instructions use.`;
    let unused;
    try {
      unused = (await listUnusedGlobalInstructionProfiles(vaultPath))
        .some((profile) => profile.id === next);
      if (unused) await removePath(destination);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError],
        `${error.message}\nFork cleanup also failed: ${cleanupError.message}\n${recovery}`);
    }
    if (unused) throw error;
    throw new Error(`${error.message}\n${recovery}`, { cause: error });
  }
}

async function addPath({
  vaultPath,
  deviceId = defaultDeviceId(),
  targetPath,
}) {
  const device = await loadLocalDevice(vaultPath, deviceId);
  const profile = device.instructions.agents?.profile;
  if (!profile) throw new Error(`${deviceId} is not using a global instructions profile`);
  return selectProfile({
    vaultPath, deviceId, profile,
    targetPaths: [...(device.instructions.agents.paths || []), targetPath],
    replacePaths: [targetPath],
  });
}

async function unlinkPath({
  vaultPath,
  deviceId = defaultDeviceId(),
  targetPath,
}) {
  const device = await loadLocalDevice(vaultPath, deviceId);
  const agents = device.instructions.agents;
  const configured = agents?.paths || [];
  let destination = resolvedDestination(targetPath);
  if (!configured.some((candidate) => resolvedDestination(candidate) === destination)) {
    const matching = await instructionPathsAt(configured, destination);
    if (!matching.length) throw new Error(`Global instructions path is not linked: ${targetPath}`);
    if (matching.length > 1) {
      throw new Error(`Several configured global instructions paths reach ${targetPath}. Use one of the configured paths.`);
    }
    destination = matching[0];
  }
  if (agents.profile && !(await unlinkableGlobalInstructionsPaths([destination])).length) {
    throw new Error('Claude instructions are automatically managed while Claude Code is installed. Use skillsync instructions disable to leave standalone local copies.');
  }
  const paths = configured.filter((candidate) => resolvedDestination(candidate) !== destination);
  if (!paths.length) {
    throw new Error('Cannot unlink the only global instructions path; disable the profile instead');
  }
  const remainingDestinations = new Set(await Promise.all(paths.map(canonicalDestination)));
  const stillLinked = await reachesInstructionEntry(remainingDestinations, await canonicalDestination(destination));
  const applied = agents?.applied_profile;
  const { profile: owned } = await inspectInstructionLink(destination, vaultPath);
  // While another path blocks a switch, the paths already switched show the selected profile.
  const detached = !stillLinked && Boolean(owned) && [applied, agents?.profile].includes(owned);
  if (detached) {
    await requireProfile(vaultPath, owned);
    const content = await projectedInstructionsContent(vaultPath, owned, destination);
    await writeAtomic(destination, content);
  } else if (!stillLinked && owned) {
    throw new Error(`Refusing to unlink a different global instructions profile: ${destination}`);
  }
  await configureGlobalInstructions({
    vaultPath,
    deviceId,
    targetPaths: paths,
    appliedProfile: applied,
  });
  return { destination, paths, detached };
}

async function applyInstructions({
  vaultPath,
  deviceId = defaultDeviceId(),
  skipBlockedPaths = false,
  backupsByPath = new Map(),
}) {
  const device = await loadLocalDevice(vaultPath, deviceId);
  const agents = device.instructions.agents;
  const paths = agents?.paths || [];
  const selected = agents?.profile;

  if (selected && !paths.length) {
    return {
      enabled: true,
      pending: true,
      profile: selected,
      paths: [],
      prunedProfiles: [],
    };
  }

  if (!selected) {
    for (const targetPath of paths) {
      const destination = resolvedDestination(targetPath);
      const { profile: owned } = await inspectInstructionLink(destination, vaultPath);
      if (!owned) continue;
      const content = await projectedInstructionsContent(vaultPath, owned, targetPath);
      await writeAtomic(destination, content);
    }
    await configureGlobalInstructions({
      vaultPath,
      deviceId,
      targetPaths: paths,
      appliedProfile: null,
    });
    return {
      enabled: false,
      ...(agents ? { paths } : {}),
      prunedProfiles: await sweepUnusedProfiles(vaultPath),
    };
  }

  const source = (await requireProfile(vaultPath, selected)).source;
  const blockedPaths = [];
  const block = blockedPathHandler(skipBlockedPaths, blockedPaths);
  const updates = new Map();
  for (const targetPath of paths) {
    const destination = resolvedDestination(targetPath);
    const { info, profile, matches, link } = await inspectInstructionLink(destination, vaultPath, selected);
    if (matches) continue;
    const canonical = await canonicalDestination(targetPath);
    const backup = backupsByPath.get(canonical);
    if (info && !profile && !backup) {
      block(blockedPathError(`Refusing to overwrite unmanaged global instructions: ${destination}. Import or link that path explicitly to resolve it.`));
      continue;
    }
    await assertOutsideVaultProfiles(vaultPath, canonical);
    updates.set(canonical, { destination, backup, previousLink: link });
  }
  if (paths.some(isCursorRulePath)) {
    await updateCursorRule(vaultPath, selected);
  }
  for (const { destination, backup, previousLink } of updates.values()) {
    await createOwnedInstructionsSymlink(
      projectedInstructionsSource(vaultPath, selected, destination),
      destination,
      { backup, previousLink },
    );
  }
  await configureGlobalInstructions({
    vaultPath,
    deviceId,
    targetPaths: paths,
    // Until every path shows the new profile, other devices must see the switch as pending.
    appliedProfile: blockedPaths.length ? agents.applied_profile : selected,
  });
  return {
    enabled: true,
    profile: selected,
    source,
    paths,
    hash: await globalInstructionsHash(source),
    blockedPaths,
    prunedProfiles: await sweepUnusedProfiles(vaultPath),
  };
}

async function disableInstructions({
  vaultPath,
  deviceId = defaultDeviceId(),
}) {
  const device = await loadLocalDevice(vaultPath, deviceId);
  if (!device.instructions.agents) return { disabled: false, destinations: [] };
  await setGlobalInstructionsProfile({
    vaultPath,
    deviceId,
    profile: null,
  });
  const result = await applyInstructions({ vaultPath, deviceId });
  return {
    disabled: true,
    destinations: result.paths.map(resolvedDestination),
  };
}

async function enableInstructions({
  vaultPath,
  deviceId = defaultDeviceId(),
  targetPath = DEFAULT_GLOBAL_INSTRUCTIONS_PATH,
  strategy,
  profile,
}) {
  if (!strategy) {
    const selected = profile || LEGACY_GLOBAL_INSTRUCTIONS_PROFILE;
    const inspected = await inspectGlobalInstructions({
      vaultPath,
      profile: selected,
      targetPath,
    });
    if (!inspected.canonicalExists) {
      strategy = 'from-local';
      profile = profile || deviceId;
    } else if (inspected.destinationExists
      && !inspected.destinationOwned
      && !inspected.sameContents) {
      if (isCursorRulePath(targetPath)) {
        throw new Error('Local Cursor rule and selected profile differ. Choose --use-vault to preserve the local rule and link the profile.');
      }
      throw new Error('Local and selected AGENTS.md profile differ. Choose --from-local or --use-vault.');
    } else {
      strategy = 'use-vault';
    }
  }
  const options = { vaultPath, deviceId, targetPaths: [targetPath] };
  let result;
  if (strategy === 'from-local') {
    result = await importProfile({ ...options, profile: profile || deviceId, sourcePath: targetPath });
  } else if (strategy === 'use-vault') {
    result = await selectProfile({ ...options, profile: profile || LEGACY_GLOBAL_INSTRUCTIONS_PROFILE });
  } else {
    throw new Error(`Unsupported global instructions strategy: ${strategy}`);
  }
  return {
    ...result,
    destination: resolvedDestination(targetPath),
    backup: result.backups[0]?.backup || null,
  };
}
