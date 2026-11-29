import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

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
  readJson,
  removePath,
  writePrivateJson,
} from './fs.js';
import { commandExists, git, gitPrivatePath, withVaultReferences } from './git.js';
import { acquireDirectoryLease } from './lease.js';

// Keep profile creation, assignment, projection and pruning serialized in this vault.
async function withInstructionMutation(vaultPath, operation) {
  const root = await gitPrivatePath(vaultPath, 'instructions')
    || path.join(vaultPath, '.skillsync-local', 'instructions');
  const release = await acquireDirectoryLease(root, { label: 'instructions update' });
  try {
    return await operation();
  } finally {
    await release();
  }
}

function instructionMutation(operation) {
  return (options) => withInstructionMutation(options.vaultPath, () => operation(options));
}

export const reconcileGlobalInstructionProviders = instructionMutation(reconcileProviders);
export const assignGlobalInstructionsProfile = instructionMutation(assignProfile);
export const selectGlobalInstructionsProfile = instructionMutation(selectProfile);
export const importGlobalInstructionsProfile = instructionMutation(importProfile);
export const forkGlobalInstructionsProfile = instructionMutation(forkProfile);
export const addGlobalInstructionsPath = instructionMutation(addPath);
export const removeGlobalInstructionsPath = instructionMutation(unlinkPath);
export const applyGlobalInstructions = instructionMutation(applyInstructions);
export const disableGlobalInstructions = instructionMutation(disableInstructions);
export const enableGlobalInstructions = instructionMutation(enableInstructions);
export const restoreReferencedSweptInstructionProfiles = instructionMutation(restoreSweptProfiles);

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
  const opencode = env.XDG_CONFIG_HOME
    ? path.join(env.XDG_CONFIG_HOME, 'opencode', 'AGENTS.md')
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
  await writeInstructionsFile(destination, content);
}

async function projectedInstructionsContent(vaultPath, profile, targetPath) {
  const content = await readFile(globalInstructionsVaultPath(vaultPath, profile));
  if (!isCursorRulePath(targetPath)) return content;
  return Buffer.concat([
    Buffer.from('---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n'),
    content,
  ]);
}

export async function globalInstructionsHash(filePath) {
  const hash = createHash('sha256');
  hash.update(await readFile(filePath));
  return `sha256:${hash.digest('hex')}`;
}

async function optionalGlobalInstructionsHash(filePath) {
  return globalInstructionsHash(filePath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function pathInfo(filePath) {
  return lstat(filePath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function optionalRealpath(filePath) {
  return realpath(filePath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function sameContents(left, right) {
  const contents = await Promise.all([
    readOptionalFile(left),
    readOptionalFile(right),
  ]);
  return Boolean(contents[0] && contents[1] && contents[0].equals(contents[1]));
}

async function readOptionalFile(filePath) {
  return readFile(filePath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

function resolvedDestination(targetPath) {
  return path.resolve(expandHome(targetPath || DEFAULT_GLOBAL_INSTRUCTIONS_PATH));
}

async function canonicalDestination(targetPath) {
  const destination = resolvedDestination(targetPath);
  const parent = await optionalRealpath(path.dirname(destination));
  return parent ? path.join(parent, path.basename(destination)) : destination;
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
async function ownedProfileAt(destination, vaultPath) {
  const info = await pathInfo(destination);
  if (!info?.isSymbolicLink()) return null;
  const [link, parent, canonicalVault] = await Promise.all([
    readlink(destination),
    realpath(path.dirname(destination)),
    optionalRealpath(vaultPath),
  ]);
  const target = path.resolve(parent, link);
  const targetParent = await optionalRealpath(path.dirname(target));
  return profileFromVaultPath(
    canonicalVault || vaultPath,
    targetParent ? path.join(targetParent, path.basename(target)) : target,
  );
}

async function isSelectedProfileLink(destination, vaultPath, profile) {
  if (await ownedProfileAt(destination, vaultPath) !== profile) return false;
  const source = projectedInstructionsSource(vaultPath, profile, destination);
  const resolved = await Promise.all([
    optionalRealpath(destination),
    optionalRealpath(source),
  ]);
  return Boolean(resolved[0] && resolved[0] === resolved[1]);
}

export async function deviceHasClaude({
  commandExistsFn = commandExists,
} = {}) {
  return commandExistsFn('claude');
}

export async function unlinkableGlobalInstructionsPaths(paths) {
  const claude = resolvedDestination(DEFAULT_CLAUDE_INSTRUCTIONS_PATH);
  if (!paths.some((targetPath) => resolvedDestination(targetPath) === claude)
    || !await deviceHasClaude()) return paths;
  return paths.filter((targetPath) => resolvedDestination(targetPath) !== claude);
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
    const info = await pathInfo(destination);
    discovered.push({
      ...candidate,
      destination,
      exists: Boolean(info),
      profile: info ? await ownedProfileAt(destination, vaultPath) : null,
      hash: info ? await optionalGlobalInstructionsHash(destination) : null,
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
    const info = await pathInfo(destination);
    const owned = info ? await ownedProfileAt(destination, vaultPath) : null;
    if (info && !owned && !await sameContents(source, destination)) {
      return {
        changed: false,
        claudeEnabled: true,
        conflicts: [destination],
      };
    }
    const backup = info && !owned ? await backupPath(destination) : null;
    let created = false;
    try {
      if (!info || backup) {
        await createOwnedInstructionsSymlink(source, destination);
        created = true;
      }
      await configureGlobalInstructions({
        vaultPath,
        deviceId,
        targetPaths: [...paths, claudePath],
        automaticPaths: [...automaticPaths, claudePath],
        appliedProfile: agents.applied_profile,
      });
    } catch (error) {
      if (created && !backup) {
        try {
          if (await ownedProfileAt(destination, vaultPath) === agents.profile) await unlink(destination);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError],
            `${error.message}\nCould not remove the provisional Claude link at ${destination}: ${rollbackError.message}`);
        }
      }
      await restoreInstructionBackups(backup ? [{ destination, backup }] : [], error);
    }
    return {
      changed: true,
      claudeEnabled: true,
      conflicts: [],
      backups: backup ? [backup] : [],
    };
  }

  if (!claudeEnabled && automaticPath) {
    const link = await ownedProfileAt(destination, vaultPath) ? await readlink(destination) : null;
    if (link !== null) await unlink(destination);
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
        if (link !== null) await symlink(link, destination, 'file');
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

export async function listGlobalInstructionProfiles(vaultPath) {
  const profiles = [];
  const legacy = globalInstructionsVaultPath(vaultPath);
  if ((await pathInfo(legacy))?.isFile()) {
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
    const id = profileId(path.basename(entry.name, '.md'));
    const profilePath = globalInstructionsVaultPath(vaultPath, id);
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
    const unused = await listUnusedGlobalInstructionProfiles(vaultPath);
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

function restoreSweptProfiles({ vaultPath }) {
  return withVaultReferences(vaultPath, async () => {
    const journal = await gitPrivatePath(vaultPath, SWEPT_PROFILES_FILE);
    if (!journal) return [];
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
    for (const profile of swept) {
      const source = globalInstructionsVaultPath('', profile).split(path.sep).join('/');
      if (!upstream.has(source)) continue;
      if (!used.has(profile)) {
        pending.push(profile);
        continue;
      }
      const cursor = cursorRuleVaultPath('', profile).split(path.sep).join('/');
      const missing = [];
      for (const file of [source, cursor]) {
        if (upstream.has(file) && !await pathInfo(path.join(vaultPath, file))) missing.push(file);
      }
      if (missing.length) {
        await git(['--literal-pathspecs', 'checkout', '@{u}', '--', ...missing], vaultPath);
        restored.push(profile);
      }
    }
    if (pending.length) await writePrivateJson(journal, pending);
    else await rm(journal, { force: true });
    return restored;
  });
}

export async function inspectGlobalInstructions({
  vaultPath,
  profile = LEGACY_GLOBAL_INSTRUCTIONS_PROFILE,
  targetPath = DEFAULT_GLOBAL_INSTRUCTIONS_PATH,
}) {
  const source = globalInstructionsVaultPath(vaultPath, profile);
  const destination = resolvedDestination(targetPath);
  const [sourceInfo, destinationInfo] = await Promise.all([
    pathInfo(source),
    pathInfo(destination),
  ]);
  const [content, localContent] = await Promise.all([
    sourceInfo?.isFile() ? projectedInstructionsContent(vaultPath, profile, targetPath) : null,
    destinationInfo ? readOptionalFile(destination) : null,
  ]);
  return {
    profile,
    source,
    destination,
    canonicalExists: Boolean(sourceInfo?.isFile()),
    destinationExists: Boolean(destinationInfo),
    destinationOwned: await isSelectedProfileLink(destination, vaultPath, profile),
    destinationProfile: await ownedProfileAt(destination, vaultPath),
    sameContents: Boolean(content && localContent && content.equals(localContent)),
  };
}

async function nextBackupPath(destination) {
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '');
  const base = `${destination}.skillsync-backup-${timestamp}`;
  let candidate = base;
  let suffix = 1;
  while (await pathInfo(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

async function backupPath(destination) {
  const backup = await nextBackupPath(destination);
  await rename(destination, backup);
  return backup;
}

async function createOwnedInstructionsSymlink(source, destination, { replace = false } = {}) {
  await ensureDir(path.dirname(destination));
  const [parent, target] = await Promise.all([
    realpath(path.dirname(destination)),
    realpath(source),
  ]);
  const relative = path.relative(parent, target);
  if (!replace) {
    await symlink(relative, destination, 'file');
    return;
  }
  const temporary = path.join(parent, `.skillsync-link-${randomUUID()}`);
  await symlink(relative, temporary, 'file');
  try {
    await rename(temporary, destination);
  } finally {
    await removePath(temporary);
  }
}

async function writeInstructionsFile(destination, content) {
  await ensureDir(path.dirname(destination));
  const temporary = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeFile(temporary, content, { flag: 'wx' })
    .then(() => rename(temporary, destination))
    .catch(async (error) => {
      await removePath(temporary);
      throw error;
    });
}

async function preserveUnmanagedDestinations(vaultPath, targetPaths) {
  const unmanaged = new Map();
  for (const targetPath of targetPaths) {
    const destination = resolvedDestination(targetPath);
    const info = await pathInfo(destination);
    if (!info || await ownedProfileAt(destination, vaultPath)) continue;
    if (info.isDirectory()) {
      throw new Error(`Global instructions destination is a directory: ${destination}`);
    }
    unmanaged.set(await canonicalDestination(destination), destination);
  }
  const backups = [];
  try {
    for (const destination of unmanaged.values()) {
      backups.push({
        destination,
        backup: await backupPath(destination),
      });
    }
  } catch (error) {
    await restoreInstructionBackups(backups, error);
  }
  return backups;
}

async function restoreInstructionBackups(backups, error, { onlyMissing = false } = {}) {
  const rollbackErrors = [];
  for (const { destination, backup } of [...backups].reverse()) {
    try {
      if (onlyMissing && await pathInfo(destination)) continue;
      await rename(backup, destination);
    } catch (rollbackError) {
      rollbackErrors.push(new Error(
        `Could not restore ${destination}; backup retained at ${backup}: ${rollbackError.message}`,
        { cause: rollbackError },
      ));
    }
  }
  if (rollbackErrors.length) {
    throw new AggregateError([error, ...rollbackErrors],
      `${error.message}\nInstruction backup rollback also failed: ${rollbackErrors.map((failure) => failure.message).join('; ')}`);
  }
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
}) {
  const selected = await requireProfile(vaultPath, profile);
  await initializeLocalPathState({ vaultPath, deviceId });
  const device = await loadLocalDevice(vaultPath, deviceId);
  const configured = device.instructions.agents?.paths || [];
  // While Claude Code is installed, CLAUDE.md follows the selected profile even when other paths are given.
  const claude = resolvedDestination(DEFAULT_CLAUDE_INSTRUCTIONS_PATH);
  const keepClaude = Boolean(targetPaths?.length)
    && configured.some((targetPath) => resolvedDestination(targetPath) === claude)
    && await deviceHasClaude();
  const paths = [...new Set((
    targetPaths?.length
      ? [...targetPaths, ...(keepClaude ? [claude] : [])]
      : configured.length
        ? configured
        : [DEFAULT_GLOBAL_INSTRUCTIONS_PATH]
  ).map(resolvedDestination))];
  const destinations = new Set(await Promise.all(paths.map(canonicalDestination)));
  for (const destination of destinations) {
    await assertOutsideVaultProfiles(vaultPath, destination);
  }
  const removed = [];
  for (const targetPath of device.instructions.agents?.paths || []) {
    if (destinations.has(await canonicalDestination(targetPath))) continue;
    const destination = resolvedDestination(targetPath);
    const owned = await ownedProfileAt(destination, vaultPath);
    if (!owned) continue;
    removed.push({ destination, content: await projectedInstructionsContent(vaultPath, owned, targetPath) });
  }
  const backups = await preserveUnmanagedDestinations(vaultPath, paths);
  try {
    for (const { destination, content } of removed) {
      await writeInstructionsFile(destination, content);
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
      automaticPaths: (device.instructions.agents?.auto_paths || []).map(resolvedDestination),
      appliedProfile: device.instructions.agents?.applied_profile,
    });
    await applyInstructions({ vaultPath, deviceId });
  } catch (error) {
    await restoreInstructionBackups(backups, error, { onlyMissing: true });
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
  if (requestedInfo && !await sameContents(source, requestedPath)) {
    throw new Error(`Instruction profile already exists with different content: ${requested}`);
  }

  let selected = requested;
  if (!separate && !requestedInfo) {
    const profiles = await listGlobalInstructionProfiles(vaultPath);
    const duplicate = await Promise.all(profiles.map(async (candidate) => ({
      ...candidate,
      same: await sameContents(source, candidate.path),
    }))).then((candidates) => candidates.find((candidate) => candidate.same));
    if (duplicate) selected = duplicate.id;
  }
  const selectedPath = globalInstructionsVaultPath(vaultPath, selected);
  if (!(await pathInfo(selectedPath))) {
    await writeInstructionsFile(selectedPath, content);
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
  await writeInstructionsFile(destination, await readFile(source));
  try {
    return await selectProfile({
      vaultPath,
      deviceId,
      profile: next,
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
  const paths = [...new Set([
    ...(device.instructions.agents?.paths || []),
    targetPath,
  ])];
  return selectProfile({
    vaultPath,
    deviceId,
    profile,
    targetPaths: paths,
  });
}

async function unlinkPath({
  vaultPath,
  deviceId = defaultDeviceId(),
  targetPath,
}) {
  const device = await loadLocalDevice(vaultPath, deviceId);
  const agents = device.instructions.agents;
  const destination = resolvedDestination(targetPath);
  if (!agents?.paths?.some((candidate) => resolvedDestination(candidate) === destination)) {
    throw new Error(`Global instructions path is not linked: ${targetPath}`);
  }
  if (agents.profile && !(await unlinkableGlobalInstructionsPaths(agents.paths))
    .some((candidate) => resolvedDestination(candidate) === destination)) {
    throw new Error('Claude instructions are automatically managed while Claude Code is installed. Use skillsync instructions disable to leave standalone local copies.');
  }
  const paths = agents.paths.filter((candidate) => resolvedDestination(candidate) !== destination);
  if (!paths.length) {
    throw new Error('Cannot unlink the only global instructions path; disable the profile instead');
  }
  const remainingDestinations = new Set(await Promise.all(paths.map(canonicalDestination)));
  const stillLinked = remainingDestinations.has(await canonicalDestination(targetPath));
  const applied = agents?.applied_profile;
  const owned = await ownedProfileAt(destination, vaultPath);
  if (!stillLinked && applied && owned === applied) {
    await requireProfile(vaultPath, applied);
    const content = await projectedInstructionsContent(vaultPath, applied, targetPath);
    await writeInstructionsFile(destination, content);
  } else if (!stillLinked && owned) {
    throw new Error(`Refusing to unlink a different global instructions profile: ${destination}`);
  }
  await configureGlobalInstructions({
    vaultPath,
    deviceId,
    targetPaths: paths,
    appliedProfile: applied,
  });
  return { destination, paths };
}

async function applyInstructions({
  vaultPath,
  deviceId = defaultDeviceId(),
}) {
  const device = await loadLocalDevice(vaultPath, deviceId);
  const agents = device.instructions.agents;
  if (!agents) {
    await configureGlobalInstructions({
      vaultPath,
      deviceId,
      targetPaths: [],
      appliedProfile: null,
    });
    return {
      enabled: false,
      prunedProfiles: await sweepUnusedProfiles(vaultPath),
    };
  }
  const paths = agents.paths || [];
  const selected = agents.profile;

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
      const owned = await ownedProfileAt(destination, vaultPath);
      if (!owned) continue;
      const content = await projectedInstructionsContent(vaultPath, owned, targetPath);
      await writeInstructionsFile(destination, content);
    }
    await configureGlobalInstructions({
      vaultPath,
      deviceId,
      targetPaths: paths,
      appliedProfile: null,
    });
    return {
      enabled: false,
      paths,
      prunedProfiles: await sweepUnusedProfiles(vaultPath),
    };
  }

  const source = (await requireProfile(vaultPath, selected)).source;
  const updates = new Map();
  for (const targetPath of paths) {
    const destination = resolvedDestination(targetPath);
    const destinationInfo = await pathInfo(destination);
    if (destinationInfo) {
      if (await isSelectedProfileLink(destination, vaultPath, selected)) continue;
      if (!await ownedProfileAt(destination, vaultPath)) {
        throw new Error(`Refusing to overwrite unmanaged global instructions: ${destination}`);
      }
    }
    const canonical = await canonicalDestination(targetPath);
    await assertOutsideVaultProfiles(vaultPath, canonical);
    updates.set(canonical, {
      destination,
      replace: Boolean(destinationInfo),
    });
  }
  if (paths.some(isCursorRulePath)) {
    await updateCursorRule(vaultPath, selected);
  }
  for (const { destination, replace } of updates.values()) {
    await createOwnedInstructionsSymlink(
      projectedInstructionsSource(vaultPath, selected, destination),
      destination,
      { replace },
    );
  }
  await configureGlobalInstructions({
    vaultPath,
    deviceId,
    targetPaths: paths,
    appliedProfile: selected,
  });
  return {
    enabled: true,
    profile: selected,
    source,
    paths,
    hash: await globalInstructionsHash(source),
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
  if (strategy === 'from-local') {
    const result = await importProfile({
      vaultPath,
      deviceId,
      profile: profile || deviceId,
      sourcePath: targetPath,
      targetPaths: [targetPath],
    });
    return {
      ...result,
      destination: resolvedDestination(targetPath),
      backup: result.backups[0]?.backup || null,
    };
  }
  if (strategy && strategy !== 'use-vault') {
    throw new Error(`Unsupported global instructions strategy: ${strategy}`);
  }
  const selected = profile || LEGACY_GLOBAL_INSTRUCTIONS_PROFILE;
  const result = await selectProfile({
    vaultPath,
    deviceId,
    profile: selected,
    targetPaths: [targetPath],
  });
  return {
    ...result,
    destination: resolvedDestination(targetPath),
    backup: result.backups[0]?.backup || null,
  };
}
