import { constants, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { access, lstat, mkdir, readlink, readdir, realpath, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';

import {
  ANTIGRAVITY_TARGET_PATHS,
  assignedTargets,
  hasLegacyDeviceReport,
  isAntigravityTargetSync,
  isGlobalInstallTarget,
  legacyReportedStateFromManifest,
  nextDesiredGeneration,
  nonNegativeInteger,
  normalizeDesiredState,
  normalizeGlobalInstalled,
  normalizeInstalled,
  normalizeTargets,
  readDeviceState,
  skillAssignmentTargets,
  writeDeviceState,
} from './device-assignments.js';
import { blockedPathError, blockedPathHandler } from './blocked-paths.js';
import {
  OWNERSHIP_MARKER,
  assertSafePathSegment,
  exists,
  expandHome,
  hashDirectory,
  pathInfo,
  readFileForScan,
  readJson,
  readSkillName,
  slugifySkillName,
  writeJson,
  writePrivateJson,
} from './fs.js';
import {
  gitPrivatePath, hashSyncedDirectory, ignoredSkillPaths, readInventoryRevision, withMatrixPublication,
  withVaultContentCache, withVaultReferences, writeMatrixAssignmentBatch,
} from './git.js';
import {
  addSkillToVault,
  aliasesOfSkillEntry,
  compareSkillToVault,
  deleteSkillFromVault,
  deleteUnusedSkills,
  ensureVault,
  hasAmbiguousSkillIdentity,
  loadRegistry,
  loadVaultConfig,
  previewSkillNames,
  skillSpellings,
  vaultSkillNames,
} from './registry.js';
import {
  applyFilesystemPlan,
  recoverFilesystemPlan,
  rollbackLatestFilesystemBackup,
} from './transaction.js';
import { VENDORS, vendorOfFolder } from './vendor.js';

const LOCAL_PATH_STATE_VERSION = 2;

export function defaultDeviceId() {
  return slugifySkillName(hostname()) || 'device';
}

export function newDevice(deviceId = defaultDeviceId()) {
  return {
    version: 1,
    device_id: deviceId,
    display_name: deviceId,
    desired_generation: 0,
    applied_generation: 0,
    targets: {},
    installed: {},
    global_installed: [],
    detected: {},
    instructions: {},
  };
}

export function devicePath(vaultPath, deviceId) {
  return path.join(
    vaultPath,
    'devices',
    `${assertSafePathSegment(deviceId, 'Device ID')}.json`,
  );
}

export function deviceStatePath(vaultPath, deviceId) {
  return path.join(
    vaultPath,
    'state',
    `${assertSafePathSegment(deviceId, 'Device ID')}.json`,
  );
}

export function globalInstructionsAssignmentPath(vaultPath, deviceId) {
  return path.join(
    vaultPath,
    'globals',
    'assignments',
    `${assertSafePathSegment(deviceId, 'Device ID')}.json`,
  );
}

export async function loadDevice(vaultPath, deviceId = defaultDeviceId(), { ensure = true } = {}) {
  return loadComposedDevice(vaultPath, deviceId, { ensure });
}

async function loadComposedDevice(vaultPath, deviceId, { ensure, local = false }) {
  if (ensure) await ensureVault(vaultPath);
  const desired = await readDeviceState(devicePath(vaultPath, deviceId));
  const reported = await readDeviceState(deviceStatePath(vaultPath, deviceId));
  const instructionSelection = await readDeviceState(globalInstructionsAssignmentPath(vaultPath, deviceId));
  const legacy = isLegacyDeviceManifest(desired) ? desired : null;
  const reportedState = normalizeReportedState(
    reported || legacy,
    deviceId,
    { legacy: Boolean(legacy && !reported) },
  );
  const desiredState = normalizeDesiredState(desired, deviceId);
  const selectedProfile = instructionSelection
    && Object.hasOwn(instructionSelection, 'profile')
    ? normalizeInstructionProfile(instructionSelection.profile)
    : reportedState.instructions.applied_profile || null;
  const privateState = local ? await requireLocalPathState(vaultPath, deviceId) : null;
  return {
    ...newDevice(deviceId),
    ...reportedState,
    desired_generation: desiredState.generation,
    targets: privateState?.targets ?? reportedState.targets,
    ...(privateState?.sharing ? { sharing: privateState.sharing } : {}),
    installed: desiredState.installed,
    global_installed: desiredState.global_installed,
    detected: privateState?.detected ?? reportedState.detected,
    instructions: composeInstructionState({
      ...reportedState.instructions,
      ...privateState?.instructions,
      profile: selectedProfile,
    }),
  };
}

async function localPathStatePath(vaultPath, deviceId) {
  const normalizedDeviceId = assertSafePathSegment(deviceId, 'Device ID');
  return await gitPrivatePath(vaultPath, 'local', 'devices', `${normalizedDeviceId}.json`)
    || path.join(vaultPath, '.skillsync-local', 'devices', `${normalizedDeviceId}.json`);
}

function normalizeLocalDetected(detected) {
  if (!detected || typeof detected !== 'object' || Array.isArray(detected)) {
    throw new Error('Local detected-skill state must be an object');
  }
  const normalized = {};
  for (const [targetName, skills] of Object.entries(detected)) {
    assertSafePathSegment(targetName, 'Target name');
    if (!Array.isArray(skills)) {
      throw new Error(`Local detected-skill state for ${targetName} must be an array`);
    }
    normalized[targetName] = skills.map((skill) => {
      if (!skill || typeof skill !== 'object' || Array.isArray(skill)) {
        throw new Error(`Local detected skill for ${targetName} must be an object`);
      }
      if (typeof skill.name !== 'string' || !skill.name) {
        throw new Error(`Local detected skill for ${targetName} must have a name`);
      }
      if (typeof skill.path !== 'string' || !skill.path) {
        throw new Error(`Local detected skill ${skill.name} must have a path`);
      }
      return {
        name: skill.name,
        path: skill.path,
        in_vault: Boolean(skill.in_vault),
        ...(VENDORS.has(skill.vendor) ? { vendor: skill.vendor } : {}),
      };
    });
  }
  return normalized;
}

function normalizeLocalTargets(targets) {
  if (!targets || typeof targets !== 'object' || Array.isArray(targets)) {
    throw new Error('Local device path state targets must be an object');
  }
  const normalized = {};
  for (const [name, target] of Object.entries(targets)) {
    assertSafePathSegment(name, 'Target name');
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      throw new Error(`Local target ${name} must be an object`);
    }
    if (typeof target.path !== 'string' || !target.path) {
      throw new Error(`Local target ${name} path must be a non-empty string`);
    }
    if (!['symlink', 'copy'].includes(target.mode)) {
      throw new Error(`Local target ${name} has unsupported mode: ${target.mode}`);
    }
    if (Object.hasOwn(target, 'scan_path')
      && (typeof target.scan_path !== 'string' || !target.scan_path)) {
      throw new Error(`Local target ${name} scan path must be a non-empty string`);
    }
    if (typeof target.auto_import !== 'boolean') {
      throw new Error(`Local target ${name} auto-import setting must be boolean`);
    }
    normalized[name] = {
      path: target.path,
      mode: isAntigravityTargetSync(name, target.path) ? 'copy' : target.mode,
      ...(target.scan_path ? { scan_path: target.scan_path } : {}),
      auto_import: target.auto_import,
    };
  }
  return normalized;
}

function normalizeLocalPathState(value, deviceId) {
  const normalizedDeviceId = assertSafePathSegment(deviceId, 'Device ID');
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Local device path state must be an object');
  }
  if (value.version !== 1 && value.version !== LOCAL_PATH_STATE_VERSION) {
    throw new Error(`Unsupported local device path state version: ${value.version}`);
  }
  if (value.device_id !== normalizedDeviceId) {
    throw new Error(`Local device path state belongs to ${value.device_id || 'another device'}, not ${normalizedDeviceId}`);
  }
  const instructions = value.instructions;
  if (!instructions || typeof instructions !== 'object' || Array.isArray(instructions)) {
    throw new Error('Local device path state instructions must be an object');
  }
  if (!Array.isArray(instructions.paths) || !Array.isArray(instructions.auto_paths)) {
    throw new Error('Local instruction paths must be arrays');
  }
  return localPathStateRecord(value, normalizeInstructionPaths(instructions), value.version);
}

function localPathStateRecord({ device_id, targets, detected, sharing }, { paths = [], auto_paths = [] } = {}, sourceVersion) {
  const normalizedDetected = normalizeLocalDetected(detected);
  return {
    version: LOCAL_PATH_STATE_VERSION,
    device_id,
    targets: normalizeLocalTargets(targets),
    ...(sharing !== undefined ? { sharing: normalizeSharing(targets, sharing) } : {}),
    // Older baselines omitted duplicate paths, so establish a fresh baseline before adoption.
    detected: sourceVersion === 1 ? {} : normalizedDetected,
    instructions: { paths, auto_paths },
  };
}

async function normalizeAntigravityTargetModes(targets) {
  for (const [name, target] of Object.entries(targets)) {
    if (target.mode !== 'copy' && await targetRequiresCopyMode(name, target.path)) {
      target.mode = 'copy';
    }
  }
}

async function readLocalPathState(vaultPath, deviceId) {
  const statePath = await localPathStatePath(vaultPath, deviceId);
  if (!await exists(statePath)) return null;
  const state = normalizeLocalPathState(await readJson(statePath), deviceId);
  await normalizeAntigravityTargetModes(state.targets);
  return state;
}

export async function requireLocalPathState(vaultPath, deviceId) {
  const state = await readLocalPathState(vaultPath, deviceId);
  if (!state) throw new Error(`Local paths for ${deviceId} are not initialized; run SkillSync setup or reconnect this device`);
  return state;
}

// The shared report keeps only names; this device's private report marks plugin and account-sync skills.
export async function localDeviceForReport(vaultPath, device) {
  const local = await requireLocalPathState(vaultPath, device.device_id);
  // A standalone copy in the same target keeps its shared entry.
  const vendorOnly = new Map(Object.entries(local.detected).map(([targetName, skills]) => {
    const standalone = new Set(skills.filter((skill) => !skill.vendor).map((skill) => skill.name));
    return [targetName, new Set(skills.filter((skill) => skill.vendor && !standalone.has(skill.name)).map((skill) => skill.name))];
  }));
  return {
    ...device,
    targets: local.targets,
    detected: Object.fromEntries(Object.entries(device.detected).map(([targetName, skills]) => [
      targetName, skills.filter((skill) => !vendorOnly.get(targetName)?.has(skill.name)),
    ])),
  };
}

async function writeLocalPathState(vaultPath, device, instructionPaths) {
  const statePath = await localPathStatePath(vaultPath, device.device_id);
  const localState = localPathStateRecord(device, instructionPaths);
  await writePrivateJson(statePath, localState);
  return localState;
}

export async function initializeLocalPathState({
  vaultPath,
  deviceId = defaultDeviceId(),
}) {
  const existing = await readLocalPathState(vaultPath, deviceId);
  if (existing) return existing;
  return withVaultReferences(vaultPath, async () => {
    const existing = await readLocalPathState(vaultPath, deviceId);
    if (existing) return existing;
    return writeLocalPathState(vaultPath, newDevice(deviceId));
  });
}

export async function migrateLegacyLocalPathState({
  vaultPath,
  deviceId = defaultDeviceId(),
}) {
  const existing = await readLocalPathState(vaultPath, deviceId);
  if (existing) return existing;
  return withVaultReferences(vaultPath, async () => {
    const existing = await readLocalPathState(vaultPath, deviceId);
    if (existing) return existing;
    const reported = await readDeviceState(deviceStatePath(vaultPath, deviceId));
    const desired = await readDeviceState(devicePath(vaultPath, deviceId));
    const legacy = isLegacyDeviceManifest(desired) ? desired : null;
    const source = reported || legacy;
    // Current reports keep target paths only in private state, so they cannot be rebuilt here.
    if (Object.values(source?.targets ?? {}).some((target) => typeof target?.path !== 'string')) {
      throw new Error(`Local paths for ${deviceId} are not initialized; run SkillSync setup or reconnect this device`);
    }
    const normalized = normalizeReportedState(
      source,
      deviceId,
      { legacy: Boolean(legacy && !reported) },
    );
    await normalizeAntigravityTargetModes(normalized.targets);
    return writeLocalPathState(vaultPath, { ...normalized, detected: {} }, normalized.instructions);
  });
}

export async function loadLocalDevice(vaultPath, deviceId = defaultDeviceId(), { ensure = true } = {}) {
  return loadComposedDevice(vaultPath, deviceId, { ensure, local: true });
}

export async function saveDevice(vaultPath, device) {
  return saveLocalReportedDevice(vaultPath, device, { saveDesired: true });
}

async function missingDeviceReport(vaultPath, device) {
  if (await exists(deviceStatePath(vaultPath, device.device_id))) return null;
  const previous = await readDeviceState(devicePath(vaultPath, device.device_id));
  await readInventoryRevision(vaultPath);
  return legacyReportedStateFromManifest(previous, device.device_id) ?? reportedStateFromDevice(device);
}

async function persistDesiredDevice(vaultPath, device) {
  await ensureVault(vaultPath);
  const { device_id: deviceId } = device;
  const reported = await missingDeviceReport(vaultPath, device);
  if (reported) {
    await writeDeviceState(vaultPath, [{
      filePath: deviceStatePath(vaultPath, deviceId),
      value: reported,
      write: writeJson,
    }]);
  }
  await writeJson(devicePath(vaultPath, deviceId), normalizeDesiredState(device, deviceId));
}

async function saveLocalReportedDevice(vaultPath, device, options) {
  return withVaultReferences(vaultPath, async () => {
    if (options?.inventoryRevision !== undefined
      && await readInventoryRevision(vaultPath) !== options.inventoryRevision) {
      throw new Error('Device inventory changed during sync; retry');
    }
    return persistLocalReportedDevice(vaultPath, device, options);
  });
}

// Private persistence helpers require the caller to own references throughout rollback.
async function persistLocalReportedDevice(vaultPath, device, { saveDesired = false } = {}) {
  await ensureVault(vaultPath);
  const normalized = normalizeDevice(device);
  const localState = localPathStateRecord(normalized, normalized.instructions.agents);
  for (const skills of Object.values(localState.detected)) {
    skills.sort((left, right) => compareCodeUnits(left.name, right.name) || compareCodeUnits(left.path, right.path));
  }
  const updates = [
    {
      filePath: await localPathStatePath(vaultPath, normalized.device_id),
      value: localState,
      write: writePrivateJson,
    },
    {
      filePath: deviceStatePath(vaultPath, normalized.device_id),
      value: reportedStateFromDevice(normalized),
      write: writeJson,
    },
  ];
  const desiredPath = devicePath(vaultPath, normalized.device_id);
  const desired = await readJson(desiredPath, null);
  if (saveDesired || !desired || isLegacyDeviceManifest(desired)) {
    updates.push({
      filePath: desiredPath,
      value: normalizeDesiredState(!saveDesired && desired ? desired : normalized, normalized.device_id),
      write: writeJson,
    });
  }
  await writeDeviceState(vaultPath, updates);
  return normalized;
}

function isLegacyDeviceManifest(value) {
  return hasLegacyDeviceReport(value) || Boolean(value && Object.hasOwn(value, 'desired_generation'));
}

function normalizeReportedState(value, deviceId, { legacy = false } = {}) {
  return {
    version: 1,
    device_id: deviceId,
    display_name: value?.display_name || value?.device_id || deviceId,
    applied_generation: nonNegativeInteger(value?.applied_generation),
    ...(value?.blocked === true ? { blocked: true } : {}),
    targets: normalizeTargets(value?.targets, { defaultAutoImport: !legacy }),
    detected: value?.detected && typeof value.detected === 'object' ? value.detected : {},
    instructions: normalizeInstructionFields(value?.instructions, { reported: true }),
  };
}

function reportedStateFromDevice(device) {
  return {
    version: 1,
    device_id: device.device_id,
    display_name: device.display_name,
    applied_generation: device.applied_generation,
    ...(device?.blocked === true ? { blocked: true } : {}),
    targets: serializeReportedTargets(device.targets),
    detected: serializeReportedDetected(device.detected),
    instructions: reportedInstructionsFromDevice(device.instructions),
  };
}

function normalizeDevice(device) {
  const normalizedDeviceId = assertSafePathSegment(device.device_id || defaultDeviceId(), 'Device ID');
  return {
    version: 1,
    device_id: normalizedDeviceId,
    display_name: device?.display_name || device?.device_id || normalizedDeviceId,
    desired_generation: nonNegativeInteger(device?.desired_generation),
    applied_generation: nonNegativeInteger(device?.applied_generation),
    ...(device?.blocked === true ? { blocked: true } : {}),
    targets: normalizeTargets(device?.targets),
    ...(device.sharing ? { sharing: device.sharing } : {}),
    installed: normalizeInstalled(device?.installed),
    global_installed: normalizeGlobalInstalled(device),
    detected: device?.detected && typeof device.detected === 'object' ? device.detected : {},
    instructions: composeInstructionState(normalizeInstructionFields(device?.instructions)),
  };
}

function bumpDesiredGeneration(device) {
  device.desired_generation = nextDesiredGeneration(device.desired_generation, device.device_id);
}

function serializeReportedTargets(targets) {
  return Object.fromEntries(Object.entries(targets || {}).map(([name, target]) => [
    name,
    {
      auto_adopt: Boolean(target.auto_import),
    },
  ]));
}

// Persist scan results in exact code-unit order, independent of display collation.
function compareCodeUnits(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function serializeReportedDetected(detected) {
  return Object.fromEntries(Object.entries(detected || {}).map(([targetName, skills]) => [
    targetName,
    [...new Map((Array.isArray(skills) ? skills : []).map((skill) => [skill.name, {
      name: skill.name,
      in_vault: Boolean(skill.in_vault),
    }])).values()].sort((left, right) => compareCodeUnits(left.name, right.name)),
  ]));
}

function normalizeInstructionProfile(profile) {
  if (profile === null || profile === undefined || profile === '') return null;
  return assertSafePathSegment(profile, 'Instruction profile');
}

function normalizeInstructionPaths(agents) {
  const values = Array.isArray(agents?.paths)
    ? agents.paths
    : typeof agents?.path === 'string' && agents.path
      ? [agents.path]
      : [];
  const paths = new Set(values.filter((value) => typeof value === 'string' && value));
  const automaticPaths = Array.isArray(agents?.auto_paths) ? agents.auto_paths : [];
  return {
    paths: [...paths],
    auto_paths: [...new Set(automaticPaths.filter((value) => paths.has(value)))],
  };
}

function normalizeInstructionFields(instructions, { reported = false } = {}) {
  const agents = instructions?.agents;
  const version = nonNegativeInteger(instructions?.version);
  if (!agents || typeof agents !== 'object') return { version };
  return {
    version,
    profile: reported ? null : normalizeInstructionProfile(agents.profile),
    ...normalizeInstructionPaths(agents),
    applied_profile: normalizeInstructionProfile(
      agents.applied_profile ?? (reported && agents.enabled ? 'shared' : null),
    ),
  };
}

function composeInstructionState({
  version, profile = null, paths = [], auto_paths: automaticPaths = [],
  applied_profile: appliedProfile = null,
}) {
  if (!profile && !paths.length && !appliedProfile) return version ? { version } : {};
  return {
    version,
    agents: {
      profile,
      paths,
      ...(automaticPaths.length ? { auto_paths: automaticPaths } : {}),
      ...(paths[0] ? { path: paths[0] } : {}),
      applied_profile: appliedProfile,
      enabled: Boolean(profile),
    },
  };
}

function reportedInstructionsFromDevice({ version, agents }) {
  const appliedProfile = agents?.applied_profile;
  if (!appliedProfile) return version ? { version } : {};
  return {
    version,
    agents: {
      applied_profile: appliedProfile,
    },
  };
}

export async function setGlobalInstructionsProfile({
  vaultPath,
  deviceId = defaultDeviceId(),
  profile,
}) {
  const device = await loadDevice(vaultPath, deviceId);
  const nextProfile = normalizeInstructionProfile(profile);
  if (device.instructions.agents?.profile === nextProfile) return device;
  await writeJson(globalInstructionsAssignmentPath(vaultPath, deviceId), {
    version: 1,
    device_id: device.device_id,
    profile: nextProfile,
  });
  return loadDevice(vaultPath, deviceId);
}

export async function configureGlobalInstructions({
  vaultPath,
  deviceId = defaultDeviceId(),
  targetPaths,
  targetPath,
  automaticPaths,
  appliedProfile,
}) {
  const inventoryRevision = await readInventoryRevision(vaultPath);
  await initializeLocalPathState({ vaultPath, deviceId });
  const device = await loadLocalDevice(vaultPath, deviceId);
  const paths = targetPaths || (targetPath ? [targetPath] : device.instructions.agents?.paths || []);
  const autoPaths = automaticPaths || device.instructions.agents?.auto_paths || [];
  device.instructions.agents = {
    ...(device.instructions.agents || {}),
    paths: [...paths],
    auto_paths: [...autoPaths],
    applied_profile: normalizeInstructionProfile(appliedProfile),
  };
  device.instructions.version = 1;
  return saveLocalReportedDevice(vaultPath, device, { inventoryRevision });
}

export async function targetRequiresCopyMode(name, targetPath) {
  if (isAntigravityTargetSync(name, targetPath)) return true;
  if (typeof targetPath !== 'string' || !targetPath) return false;
  const canonical = safeCanonicalTargetRoot(expandHome(targetPath));
  if (!canonical) return false;
  return ANTIGRAVITY_TARGET_PATHS.some((candidate) => safeCanonicalTargetRoot(expandHome(candidate)) === canonical);
}

export async function addTarget({
  vaultPath,
  deviceId = defaultDeviceId(),
  name,
  targetPath,
  mode,
  scanPath,
  autoImport,
}) {
  assertSafePathSegment(name, 'Target name');
  if (isGlobalInstallTarget(name)) throw new Error(`Target name is reserved for device-global installs: ${name}`);
  if (!targetPath) throw new Error('Target path is required');
  if (mode != null && !['symlink', 'copy'].includes(mode)) throw new Error(`Unsupported target mode: ${mode}`);
  await validateDirectoryPath(targetPath, 'Skill target');
  if (scanPath) await validateDirectoryPath(scanPath, 'Scan path');
  const requiresCopy = await targetRequiresCopyMode(name, targetPath);
  const resolvedMode = mode ?? (requiresCopy ? 'copy' : 'symlink');
  if (requiresCopy && resolvedMode !== 'copy') {
    throw new Error(`Target ${name} requires copy mode because Antigravity blocks symlinks into the SkillSync vault`);
  }
  const inventoryRevision = await readInventoryRevision(vaultPath);
  await initializeLocalPathState({ vaultPath, deviceId });
  const device = await loadLocalDevice(vaultPath, deviceId);
  const previousTarget = Object.hasOwn(device.targets, name) ? device.targets[name] : undefined;
  const samePath = previousTarget && path.resolve(expandHome(previousTarget.path)) === path.resolve(expandHome(targetPath));
  // Hermes installs into a subfolder of the directory it scans. A separate
  // scan location still resets to the target when it is omitted on re-add.
  const parentScan = samePath && previousTarget.scan_path
    && pathInside(expandHome(targetPath), expandHome(previousTarget.scan_path));
  const nextScanPath = scanPath ?? (parentScan ? previousTarget.scan_path : undefined);
  const nextTarget = {
    path: targetPath,
    mode: samePath && !mode && !requiresCopy ? previousTarget.mode : resolvedMode,
    ...(nextScanPath ? { scan_path: nextScanPath } : {}),
    auto_import: typeof autoImport === 'boolean'
      ? autoImport
      : previousTarget?.auto_import ?? true,
  };
  const publishTarget = async () => {
    if (JSON.stringify(previousTarget) !== JSON.stringify(nextTarget)) {
      if (previousTarget?.path !== nextTarget.path || previousTarget?.scan_path !== nextTarget.scan_path) {
        delete device.detected[name];
      }
      device.targets[name] = nextTarget;
    }
    await saveLocalReportedDevice(vaultPath, device, { inventoryRevision });
  };
  if (!previousTarget) await groupTargetRoots({ ...device.targets, [name]: nextTarget });
  if (previousTarget
    && (previousTarget.path !== nextTarget.path || previousTarget.mode !== nextTarget.mode)) {
    const plan = await planLinks({
      vaultPath,
      deviceId,
      device: { ...device, targets: { ...device.targets, [name]: nextTarget } },
    });
    if (plan.operations.some((operation) => operation.targetNames.includes(name))) {
      await requireWritableTargetRoot(nextTarget.path);
    }
    await removeOwnedTargetProjections({ vaultPath, device, name, afterApply: publishTarget });
  } else {
    await publishTarget();
  }
  return device;
}

async function requireWritableTargetRoot(targetPath) {
  let directory = path.resolve(expandHome(targetPath));
  while (true) {
    const info = await pathInfo(directory);
    if (info) {
      await access(directory, constants.W_OK | constants.X_OK);
      return;
    }
    directory = path.dirname(directory);
  }
}

export async function removeTarget({ vaultPath, deviceId = defaultDeviceId(), name }) {
  assertSafePathSegment(name, 'Target name');
  let device = await loadLocalDevice(vaultPath, deviceId);
  if (!Object.hasOwn(device.targets, name)) throw new Error(`Unknown target on this device: ${name}`);
  await removeOwnedTargetProjections({
    vaultPath,
    device,
    name,
    afterApply: () => withVaultReferences(vaultPath, async () => {
      await readInventoryRevision(vaultPath);
      device = await loadLocalDevice(vaultPath, deviceId);
      delete device.targets[name];
      delete device.detected[name];
      if (device.sharing) {
        device.sharing.targets = device.sharing.targets.filter((target) => target !== name);
        if (device.sharing.targets.length < 2) delete device.sharing;
      }
      let assignmentsChanged = false;
      for (const [skillName, targets] of Object.entries(device.installed)) {
        const index = targets.indexOf(name);
        if (index >= 0) {
          targets.splice(index, 1);
          assignmentsChanged = true;
        }
        if (!targets.length) delete device.installed[skillName];
      }
      if (assignmentsChanged) bumpDesiredGeneration(device);
      await persistLocalReportedDevice(vaultPath, device, { saveDesired: true });
    }),
  });
  return device;
}

async function removeOwnedTargetProjections({ vaultPath, device, name, afterApply }) {
  const targetConfig = device.targets[name];
  if (!targetConfig?.path) {
    await afterApply?.();
    return;
  }
  const targetPath = path.resolve(expandHome(targetConfig.path));
  await applyFilesystemPlan({
    vaultPath,
    deviceId: device.device_id,
    // A previous sync may have stopped while updating several of this device's targets.
    roots: approvedProjectionRoots(device),
    afterApply,
    plan: async () => {
      // An explicit move or removal can detach an unusable path. Never touch
      // the file or broken link that now occupies the former directory.
      const entries = await readdir(targetPath).catch((error) => {
        if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return [];
        throw error;
      });
      if (!entries.length) return [];
      const registry = await loadRegistry(vaultPath);
      const operations = [];
      const canonicalPath = canonicalTargetRoot(targetPath);
      const sharedTargets = new Set();
      for (const [targetName, target] of Object.entries(device.targets)) {
        if (targetName !== name
          && safeCanonicalTargetRoot(expandHome(target.path)) === canonicalPath) {
          sharedTargets.add(targetName);
        }
      }
      const shouldRemove = projectionRemovalCheck({ vaultPath, device, registry });
      const retained = (skill) => assignedTargets(device, skill).some((targetName) => sharedTargets.has(targetName));
      for (const skillName of entries) {
        if (retained(skillName)) continue;
        const destination = path.join(targetPath, skillName);
        if (!await shouldRemove(destination, retained)) continue;
        operations.push({ type: 'remove', destination, skillName, targetNames: [name] });
      }
      return operations;
    },
  });
}

export async function setTargetAutoImport(options) {
  const name = assertSafePathSegment(options.name, 'Target name');
  return setAutoImport(options, name);
}

export function setDeviceAutoImport(options) {
  return setAutoImport(options);
}

async function setAutoImport({ vaultPath, deviceId = defaultDeviceId(), enabled }, name) {
  const inventoryRevision = await readInventoryRevision(vaultPath);
  const device = await loadLocalDevice(vaultPath, deviceId);
  if (name !== undefined && !Object.hasOwn(device.targets, name)) {
    throw new Error(`Unknown target on this device: ${name}`);
  }

  const baseline = {};
  let changed = false;
  for (const [key, target] of Object.entries(device.targets)) {
    if (name !== undefined && name !== key) continue;
    if (enabled && (!target.auto_import || !Array.isArray(device.detected[key]))) baseline[key] = target;
    if (target.auto_import === Boolean(enabled)) continue;
    target.auto_import = Boolean(enabled);
    changed = true;
  }
  // Refresh only newly enabled targets. Other targets may have skills awaiting adoption.
  if (Object.keys(baseline).length) {
    const { detected } = await detectTargets(vaultPath, baseline);
    Object.assign(device.detected, detected);
    changed = true;
  }
  if (changed) await saveLocalReportedDevice(vaultPath, device, { inventoryRevision });
  return device;
}

export function validateRequestedTargets(device, requestedTargets) {
  const wantsGlobalInstall = requestedTargets.some(isGlobalInstallTarget);
  const selectedTargets = [...new Set(requestedTargets.filter((target) => !isGlobalInstallTarget(target)))].sort();
  if (!selectedTargets.length && !wantsGlobalInstall) {
    throw new Error('No targets configured. Add one with: skillsync target add <name> <path>, or use --global for a device-global install.');
  }
  for (const target of selectedTargets) {
    if (!Object.hasOwn(device.targets, target)) throw new Error(`Unknown target on this device: ${target}`);
  }
  return { selectedTargets, wantsGlobalInstall };
}

function normalizeSharing(targets, sharing) {
  if (!Array.isArray(sharing?.targets) || !Array.isArray(sharing.exclude)) {
    throw new Error('Skill sharing requires target and exclusion lists');
  }
  for (const target of sharing.targets) assertSafePathSegment(target, 'Shared target name');
  const { selectedTargets, wantsGlobalInstall } = validateRequestedTargets({ targets }, sharing.targets);
  if (wantsGlobalInstall || selectedTargets.length < 2) {
    throw new Error('Choose at least two distinct skill targets for sharing. Global installs cannot be shared.');
  }
  if (selectedTargets.includes('codex') && selectedTargets.some((name) => name !== 'codex' && isAgentsTarget(targets[name]))) {
    throw new Error('Codex already reads ~/.agents/skills. Choose only one of those destinations for sharing.');
  }
  for (const name of sharing.exclude) assertSafePathSegment(name, 'Excluded skill name');
  return { targets: selectedTargets, exclude: [...new Set(sharing.exclude)].sort() };
}

function isAgentsTarget(target) {
  return target?.path && path.resolve(expandHome(target.path)) === expandHome('~/.agents/skills');
}

// Codex also reads ~/.agents/skills. An assignment there covers Codex without a second projection.
async function sharedDestinations(device, name, sources, conflicts) {
  const { targets, exclude } = device.sharing;
  if (exclude.includes(name)) return [];
  const viaAgents = targets.includes('codex') && sources.some((source) => isAgentsTarget(device.targets[source]));
  if (!viaAgents && !sources.some((source) => targets.includes(source))) return [];

  const additions = [];
  for (const target of targets) {
    if (sources.includes(target)) continue;
    if (target === 'codex') {
      const alternate = path.join(expandHome('~/.agents/skills'), name, 'SKILL.md');
      if (viaAgents || scanEntryInfo(alternate)?.isFile()) continue;
    }
    const destination = path.join(expandHome(device.targets[target].path), name);
    if (await pathInfo(destination)) {
      conflicts.push({ name, target, path: destination, reason: `Skipped sharing with ${target} because the path is occupied.` });
      continue;
    }
    additions.push(target);
  }
  return additions;
}

export async function setSkillSharing({
  vaultPath, deviceId = defaultDeviceId(), sharing, includeExisting = false, dryRun = false,
}) {
  async function configure() {
    if (!dryRun) await readInventoryRevision(vaultPath);
    const device = await loadLocalDevice(vaultPath, deviceId, { ensure: false });
    const changes = [];
    const conflicts = [];
    if (sharing === null) delete device.sharing;
    else device.sharing = normalizeSharing(device.targets, sharing);

    if (includeExisting && device.sharing) {
      for (const [name, sources] of Object.entries(device.installed)) {
        const additions = await sharedDestinations(device, name, sources, conflicts);
        if (!additions.length) continue;
        if (!await exists(path.join(vaultPath, 'skills', name, 'SKILL.md'))) {
          throw new Error(`Skill not found in vault: ${name}`);
        }
        changes.push({ name, targets: additions });
        device.installed[name] = [...sources, ...additions].sort();
      }
      if (changes.length) bumpDesiredGeneration(device);
    }
    if (!dryRun) await persistLocalReportedDevice(vaultPath, device, { saveDesired: changes.length > 0 });
    return { sharing: device.sharing, changes, conflicts };
  }
  return dryRun ? configure() : withVaultReferences(vaultPath, configure);
}

function updateSkillAssignment(device, global, name, targets, wantsGlobal) {
  const changed = JSON.stringify(assignedTargets(device, name)) !== JSON.stringify(targets)
    || wantsGlobal !== global.has(name);
  if (targets.length) device.installed[name] = targets;
  else delete device.installed[name];
  if (wantsGlobal) global.add(name);
  else global.delete(name);
  return changed;
}

export async function applyMatrixAssignments({ vaultPath, changes, editor = 'matrix editor' }) {
  return withMatrixPublication(vaultPath, () => withVaultReferences(vaultPath, async (referencesRoot) => {
    const registry = await loadRegistry(vaultPath);
    const devices = new Map((await listDevices(vaultPath)).map((device) => [device.device_id, device]));
    const changed = new Map();
    for (const { skillName, deviceId, displayName, before, after } of changes) {
      assertSafePathSegment(skillName, 'Skill name');
      if (!Object.hasOwn(registry.skills, skillName)
        || (after.length && !await exists(path.join(vaultPath, 'skills', skillName, 'SKILL.md')))) {
        throw new Error(`${skillName} was removed from the vault while the ${editor} was open. Reopen the editor and try again.`);
      }
      const device = devices.get(deviceId);
      if (!device) {
        throw new Error(`${displayName} was removed while the ${editor} was open. Reopen the editor and try again.`);
      }
      if (JSON.stringify(skillAssignmentTargets(device, skillName)) !== JSON.stringify(before)) {
        throw new Error(`${skillName} on ${displayName} changed while the ${editor} was open. Reopen the editor to review its current assignments and try again.`);
      }
      const unavailable = after.find((target) => !isGlobalInstallTarget(target) && !Object.hasOwn(device.targets, target));
      if (unavailable) {
        throw new Error(`${unavailable} is no longer configured on ${displayName}. Reopen the editor and choose its current destinations.`);
      }
      const { selectedTargets, wantsGlobalInstall } = after.length
        ? validateRequestedTargets(device, after) : { selectedTargets: [], wantsGlobalInstall: false };
      const global = new Set(device.global_installed);
      if (updateSkillAssignment(device, global, skillName, selectedTargets, wantsGlobalInstall)) {
        device.global_installed = [...global].sort();
        bumpDesiredGeneration(device);
        changed.set(deviceId, device);
      }
    }

    const updates = [];
    for (const [deviceId, device] of changed) {
      const reported = await missingDeviceReport(vaultPath, device);
      if (reported) updates.push({ directory: 'state', deviceId, value: reported });
      updates.push({ directory: 'devices', deviceId, value: normalizeDesiredState(device, deviceId) });
    }
    await writeMatrixAssignmentBatch(vaultPath, referencesRoot, updates);
  }));
}

export async function setSkillTargets({ skillName, ...options }) {
  return assignSkills({ ...options, skillNames: [skillName] }, true);
}

export async function installSkill({ skillName, ...options }) {
  return installSkills({ ...options, skillNames: [skillName] });
}

export async function installSkills(options) {
  return assignSkills(options, false);
}

export function addSkillWithTargets(options) {
  if (!options.targets.length) return addSkillToVault(options);
  return addSkillToVault(options, (name) => assignRegisteredSkills(options, [name]));
}

async function applySkillAssignments(device, names, targets, { replace = false, adoptionConflicts } = {}) {
  const requestedTargets = targets?.length ? targets : Object.keys(device.targets);
  const requested = validateRequestedTargets(device, requestedTargets);
  const global = new Set(device.global_installed);
  let changed = false;
  for (const name of names) {
    const previousTargets = assignedTargets(device, name);
    const selectedTargets = replace
      ? requested.selectedTargets
      : [...new Set([...previousTargets, ...requested.selectedTargets])].sort();
    // Expand only the first adoption on this device. Later edits and uninstalls are explicit choices.
    if (adoptionConflicts && device.sharing && !previousTargets.length && !global.has(name)) {
      selectedTargets.push(...await sharedDestinations(device, name, selectedTargets, adoptionConflicts));
      selectedTargets.sort();
    }
    const nextGlobal = requested.wantsGlobalInstall || (!replace && global.has(name));
    if (updateSkillAssignment(device, global, name, selectedTargets, nextGlobal)) changed = true;
  }
  device.global_installed = [...global].sort();
  if (changed) bumpDesiredGeneration(device);
}

async function assignSkills(options, replace) {
  const { vaultPath, skillNames } = options;
  const names = [...new Set(skillNames)];
  for (const name of names) assertSafePathSegment(name, 'Skill name');
  return withVaultReferences(vaultPath, async () => {
    const registry = await loadRegistry(vaultPath);
    for (const name of names) {
      if (!Object.hasOwn(registry.skills, name) || !await exists(path.join(vaultPath, 'skills', name, 'SKILL.md'))) {
        throw new Error(`Skill not found in vault: ${name}`);
      }
    }
    return assignRegisteredSkills(options, names, replace);
  });
}

async function assignRegisteredSkills({ vaultPath, deviceId = defaultDeviceId(), targets, adoptionConflicts }, names, replace = false) {
  const device = adoptionConflicts ? await loadLocalDevice(vaultPath, deviceId) : await loadDevice(vaultPath, deviceId);
  if (!names.length) return device;
  await applySkillAssignments(device, names, targets, { replace, adoptionConflicts });
  await persistDesiredDevice(vaultPath, device);
  return device;
}

export async function uninstallSkill({ vaultPath, deviceId = defaultDeviceId(), skillName, targets }) {
  return uninstallSkills({ vaultPath, deviceId, skillNames: [skillName], targets });
}

export async function uninstallSkills(options) {
  return (await unassignSkills(options)).device;
}

// Report the assignments that actually changed under the lock, even if a menu is stale.
export async function unassignSkills({ vaultPath, deviceId = defaultDeviceId(), skillNames, targets }) {
  const names = [...new Set(skillNames)];
  for (const name of names) assertSafePathSegment(name, 'Skill name');
  return withVaultReferences(vaultPath, async () => {
    const device = await loadDevice(vaultPath, deviceId);
    const global = new Set(device.global_installed);
    const removeGlobal = !targets?.length || targets.some(isGlobalInstallTarget);
    const removedTargets = new Set((targets || []).filter((target) => !isGlobalInstallTarget(target)));
    const removedNames = new Set();
    let hadAssignment = false;
    for (const name of names) {
      const previousTargets = assignedTargets(device, name);
      const previousGlobal = global.has(name);
      if (!previousTargets.length && !previousGlobal) continue;
      hadAssignment = true;
      const nextTargets = targets?.length
        ? previousTargets.filter((target) => !removedTargets.has(target))
        : [];
      if (nextTargets.length) device.installed[name] = nextTargets;
      else delete device.installed[name];
      if (removeGlobal) global.delete(name);
      if (previousTargets.length !== nextTargets.length || previousGlobal !== global.has(name)) {
        removedNames.add(name);
      }
    }
    if (hadAssignment) {
      device.global_installed = [...global].sort();
      if (removedNames.size) bumpDesiredGeneration(device);
      await persistDesiredDevice(vaultPath, device);
    }
    return { device, removed: removedNames.size > 0, removedNames };
  });
}

function presentSkillNames(devices) {
  const present = new Set();
  for (const device of devices) {
    for (const skillName of Object.keys(device.installed || {})) present.add(skillName);
    for (const skillName of device.global_installed || []) present.add(skillName);
    for (const skills of Object.values(device.detected || {})) {
      for (const skill of Array.isArray(skills) ? skills : []) {
        if (skill?.name) present.add(skill.name);
      }
    }
  }
  return present;
}

export async function referencedSkillNames(vaultPath) {
  return presentSkillNames(await listDevices(vaultPath));
}

export async function listUnusedSkills(vaultPath, options = {}) {
  const { unused } = await inspectUnusedSkills(vaultPath, options);
  return unused;
}

async function inspectUnusedSkills(vaultPath, { deviceId, detected, inventoryRevision }) {
  const registry = await loadRegistry(vaultPath);
  const devices = await listDevices(vaultPath);
  const currentRevision = await readInventoryRevision(vaultPath);
  if (inventoryRevision !== undefined && currentRevision !== inventoryRevision) {
    throw new Error('Device inventory changed during sync; retry');
  }
  const inventory = detected === undefined || inventoryRevision === undefined ? devices : devices.map((device) => (
    device.device_id === deviceId ? { ...device, detected } : device
  ));
  const present = presentSkillNames(inventory);
  const unused = Object.keys(registry.skills).filter((name) => !present.has(name)).sort();
  if (!unused.length || !present.size) return { unused, registry, devices };
  const nonAscii = (name) => /[^\x00-\x7f]/.test(name);
  if (!unused.some(nonAscii) && !Array.from(present).some(nonAscii)) return { unused, registry, devices };

  const spellings = skillSpellings(present);
  const skillsDir = path.join(vaultPath, 'skills');
  const unreferenced = [];
  for (const name of unused) {
    const candidates = spellings.get(name.normalize('NFC'));
    if (candidates) {
      const entry = await pathInfo(path.join(skillsDir, name), { bigint: true });
      if (entry && (await aliasesOfSkillEntry(skillsDir, entry, candidates)).length) continue;
    }
    unreferenced.push(name);
  }
  return { unused: unreferenced, registry, devices };
}

export async function sweepUnusedSkills({ vaultPath, requirePolicy = true, deviceId, detected, inventoryRevision, beforeDelete, sweptPath }) {
  if (requirePolicy) {
    const config = await loadVaultConfig(vaultPath);
    if (!config.policies.delete_unassigned_skills) return [];
  }
  const unused = await listUnusedSkills(vaultPath, { deviceId, detected, inventoryRevision });
  if (!unused.length) return [];
  if (beforeDelete == null) {
    const candidates = new Set(unused);
    return withVaultReferences(vaultPath, async () => {
      if (requirePolicy && !(await loadVaultConfig(vaultPath)).policies.delete_unassigned_skills) return [];
      const current = await inspectUnusedSkills(vaultPath, { deviceId, detected, inventoryRevision });
      const skillNames = current.unused.filter((name) => candidates.has(name));
      if (!skillNames.length) return [];
      return deleteUnusedSkills({ vaultPath, skillNames, registry: current.registry, devices: current.devices, sweptPath });
    });
  }
  const deleted = [];
  for (const skillName of unused) {
    const committed = await deleteSkillFromVault({
      vaultPath,
      skillName,
      eligible: async () => {
        if (requirePolicy && !(await loadVaultConfig(vaultPath)).policies.delete_unassigned_skills) return false;
        const { unused, registry, devices } = await inspectUnusedSkills(vaultPath, { deviceId, detected, inventoryRevision });
        if (!unused.includes(skillName)) return false;
        // The callback is allowed to edit the checkout, so deletion will check again afterwards.
        if (await hasAmbiguousSkillIdentity({ vaultPath, skillName, registry, devices })) return false;
        await beforeDelete(skillName);
        return true;
      },
    });
    if (committed) deleted.push(skillName);
  }
  return deleted;
}

async function validateDirectoryPath(targetPath, label) {
  const resolved = path.resolve(expandHome(targetPath));
  // A missing folder can be created later. A missing link destination needs repair first.
  for (let current = resolved; ; current = path.dirname(current)) {
    try {
      const info = await stat(current);
      if (!info.isDirectory()) throw new Error(`${label} is not a directory: ${resolved}`);
      return current === resolved ? info : null;
    } catch (error) {
      if (error.code === 'ENOTDIR') throw new Error(`${label} is not a directory: ${resolved}`, { cause: error });
      if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error;
      const destination = await readlink(current).catch((cause) => {
        if (cause.code === 'ENOENT' || cause.code === 'ELOOP') return null;
        throw cause;
      });
      if (destination !== null) {
        const detail = `${current} -> ${destination}`;
        const location = current === resolved ? detail : `${resolved} (via ${detail})`;
        const problem = error.code === 'ELOOP' ? 'has a symlink loop' : 'is a broken symlink';
        throw new Error(`${label} ${problem}: ${location}. Repair or remove the link and retry.`, { cause: error });
      }
      if (path.dirname(current) === current) throw error;
    }
  }
}

async function validateTargetRoot(targetConfig) {
  const targetPath = path.resolve(expandHome(targetConfig.path));
  const targetInfo = await validateDirectoryPath(targetPath, 'Skill target');
  const scanPath = targetConfig.scan_path ? path.resolve(expandHome(targetConfig.scan_path)) : targetPath;
  const scanInfo = scanPath === targetPath
    ? targetInfo
    : await validateDirectoryPath(scanPath, 'Scan path');
  return { targetPath, targetInfo, scanPath, scanInfo };
}

// Targets that share a folder form one group; groups must agree on mode and must not nest.
async function groupTargetRoots(targets, desiredByTarget = new Map()) {
  const targetGroups = new Map();
  const roots = new Map();
  for (const [targetName, targetConfig] of Object.entries(targets)) {
    const root = await validateTargetRoot(targetConfig);
    roots.set(targetName, root);
    const { targetPath, targetInfo } = root;
    const canonicalPath = canonicalTargetRoot(targetPath);
    const existing = targetGroups.get(canonicalPath);
    if (existing && existing.mode !== targetConfig.mode) {
      throw new Error(`Targets sharing ${targetPath} must use the same projection mode`);
    }
    const group = existing || {
      targetPath,
      targetInfo,
      mode: targetConfig.mode || 'symlink',
      targetNames: [],
      desired: new Set(),
    };
    group.targetNames.push(targetName);
    for (const skillName of desiredByTarget.get(targetName) || []) group.desired.add(skillName);
    targetGroups.set(canonicalPath, group);
  }

  const canonicalRoots = [...targetGroups.keys()];
  for (const root of canonicalRoots) {
    if (canonicalRoots.some((candidate) => pathInside(root, candidate))) {
      throw new Error(`Configured skill targets cannot overlap: ${root}`);
    }
  }
  return { targetGroups, roots };
}

function shellArgument(value) {
  return /^[a-zA-Z0-9_.-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function quoteListName(name) {
  // The CLI rejects option values beginning with a dash before trimming list items.
  const value = name.startsWith('-') ? ' ' + name : name;
  return shellArgument(value.replaceAll(',', '\\,'));
}

export async function planLinks({
  vaultPath,
  deviceId = defaultDeviceId(),
  discardLocalChanges = false,
  preview,
  replaceUnmanagedPaths = [],
  skipBlockedPaths = false,
  requiredSkills = [],
  device: providedDevice,
}) {
  const device = providedDevice || await loadLocalDevice(vaultPath, deviceId);
  const registry = preview ? null : await loadRegistry(vaultPath);
  const approvedReplacements = new Set(replaceUnmanagedPaths.map(canonicalTargetRoot));
  const desiredByTarget = new Map();
  const blockedPaths = [];
  for (const [skillName, targets] of Object.entries(device.installed)) {
    assertSafePathSegment(skillName, 'Skill name');
    const registered = preview ? preview.available.has(skillName) : Object.hasOwn(registry.skills, skillName);
    if (!registered) continue;
    for (const targetName of targets) {
      if (!Object.hasOwn(device.targets, targetName)) {
        const target = `--target ${quoteListName(targetName)}`;
        const skill = shellArgument(skillName);
        const args = skillName.startsWith('-') ? `${target} -- ${skill}` : `${skill} ${target}`;
        blockedPaths.push(`${skillName} is assigned to ${targetName}, which this device no longer has. Add the target again or run skillsync uninstall ${args}.`);
        continue;
      }
      if (!desiredByTarget.has(targetName)) desiredByTarget.set(targetName, new Set());
      desiredByTarget.get(targetName).add(skillName);
    }
  }

  const { targetGroups } = await groupTargetRoots(device.targets, desiredByTarget);

  const operations = [];
  const required = new Set(requiredSkills);
  const blockFor = (skillName) => blockedPathHandler(skipBlockedPaths && !required.has(skillName), blockedPaths);
  const sourceHashes = new Map(preview?.sourceHashes);
  const shouldRemove = projectionRemovalCheck({ vaultPath, device, registry, preview, discardLocalChanges });
  for (const group of targetGroups.values()) {
    const entries = group.targetInfo
      ? await readdir(group.targetPath, { withFileTypes: true })
      : [];
    const retained = (skill) => group.desired.has(skill);
    for (const entry of entries) {
      if (retained(entry.name)) continue;
      const destination = path.join(group.targetPath, entry.name);
      if (!await shouldRemove(destination, retained).catch(blockFor(entry.name))) continue;
      operations.push({
        type: 'remove',
        change: 'remove',
        destination,
        skillName: entry.name,
        targetNames: group.targetNames,
      });
    }

    for (const skillName of group.desired) {
      const block = blockFor(skillName);
      const source = path.join(vaultPath, 'skills', skillName);
      const destination = path.join(group.targetPath, skillName);
      const info = await projectionInfo(destination, vaultPath, group.mode === 'symlink' ? source : null);
      // Copy protection covers every deployed file, including Git-ignored local files.
      let sourceHash;
      if (group.mode === 'copy' || info.ownedCopy) {
        if (!sourceHashes.has(skillName)) {
          sourceHashes.set(skillName, await hashDirectory(source, { includeExecutableBits: true }));
        }
        sourceHash = sourceHashes.get(skillName);
      }
      const status = await projectionStatus(info, group.mode, destination, sourceHash);
      if (status === 'ok') continue;
      if (status === 'unmanaged' && info.resolved && !info.reachable) {
        block(blockedPathError(`Refusing to overwrite unmanaged target path: ${destination} (broken link to ${info.resolved}). Repair or remove the link and retry.`));
        continue;
      }
      if (status === 'unmanaged' && !approvedReplacements.has(canonicalTargetRoot(destination))) {
        block(blockedPathError(`Refusing to overwrite unmanaged target path: ${destination}. Move or remove it and retry.`));
        continue;
      }
      if (info.ownedCopy && !discardLocalChanges) {
        const { drifted } = await copyState({ destination, marker: info.copyMarker, sourceHash, fresh: true });
        if (drifted) {
          block(copyDriftError(destination));
          continue;
        }
      }

      const operation = {
        type: group.mode,
        change: info.exists ? 'replace' : 'create',
        source,
        destination,
        skillName,
        targetNames: group.targetNames,
      };
      if (group.mode === 'copy') {
        operation.marker = {
          version: 1,
          skill: skillName,
          vault: path.resolve(vaultPath),
          source_hash: sourceHash,
        };
      }
      operations.push(operation);
    }
  }

  operations.sort((left, right) => left.destination.localeCompare(right.destination));
  return {
    generation: device.desired_generation,
    operations,
    blockedPaths,
  };
}

function safeCanonicalTargetRoot(targetPath) {
  try {
    return canonicalTargetRoot(targetPath);
  } catch (error) {
    if (['ELOOP', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

// Planning and scanning resolve a few paths for every skill in every target. Synchronous calls
// avoid a thread pool round trip for each one.
function canonicalTargetRoot(targetPath) {
  const suffix = [];
  let current = path.resolve(targetPath);
  while (true) {
    try {
      return path.join(realpathSync.native(current), ...suffix);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(targetPath);
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

export async function applyLinks(options) {
  const roots = approvedProjectionRoots(await loadLocalDevice(options.vaultPath, options.deviceId || defaultDeviceId()));
  let preparedPlan = null;
  const transaction = await applyFilesystemPlan({
    vaultPath: options.vaultPath,
    deviceId: options.deviceId || defaultDeviceId(),
    roots,
    plan: async () => {
      const device = options.device || await withVaultReferences(options.vaultPath, () => (
        loadLocalDevice(options.vaultPath, options.deviceId)
      ));
      preparedPlan = await planLinks({ ...options, device });
      return preparedPlan.operations;
    },
    fault: options.fault,
    afterApply: () => options.afterApply?.(preparedPlan),
  });
  return { ...preparedPlan, ...transaction };
}

function approvedProjectionRoots(device) {
  return Object.values(device.targets).map((target) => path.resolve(expandHome(target.path)));
}

export async function rollbackLinks({
  vaultPath,
  deviceId = defaultDeviceId(),
}) {
  return rollbackLatestFilesystemBackup({
    vaultPath,
    deviceId,
    roots: approvedProjectionRoots(await loadLocalDevice(vaultPath, deviceId)),
  });
}

export async function markDeviceApplied({
  vaultPath, deviceId = defaultDeviceId(), detected, generation, inventoryRevision, blocked = false,
}) {
  return withVaultReferences(vaultPath, async () => {
    const currentRevision = await readInventoryRevision(vaultPath);
    if (inventoryRevision !== undefined && currentRevision !== inventoryRevision) {
      throw new Error('Device inventory changed during sync; retry');
    }
    const device = await loadLocalDevice(vaultPath, deviceId);
    // Other devices keep seeing changes as pending until every path has them.
    const appliedGeneration = blocked ? device.applied_generation : generation ?? device.desired_generation;
    if (detected === undefined && device.applied_generation === appliedGeneration && Boolean(device.blocked) === blocked) {
      return device;
    }
    device.blocked = blocked;
    if (detected !== undefined) device.detected = detected;
    device.applied_generation = appliedGeneration;
    await persistLocalReportedDevice(vaultPath, device);
    return device;
  });
}

export async function managedProjections(options) {
  return withVaultContentCache(options.vaultPath, () => inspectManagedProjections(options));
}

async function inspectManagedProjections({ vaultPath, deviceId = defaultDeviceId(), device, available }) {
  device ??= await loadLocalDevice(vaultPath, deviceId);
  available ??= new Set(await vaultSkillNames(vaultPath));
  const projections = [];

  for (const [skillName, targets] of Object.entries(device.installed || {})) {
    assertSafePathSegment(skillName, 'Skill name');
    const registered = available.has(skillName);
    let sourceHash;
    for (const targetName of Array.isArray(targets) ? targets : []) {
      const targetConfig = Object.hasOwn(device.targets, targetName) ? device.targets[targetName] : null;
      const source = registered ? path.join(vaultPath, 'skills', skillName) : null;
      const destination = targetConfig ? path.join(expandHome(targetConfig.path), skillName) : null;
      const mode = targetConfig?.mode || 'symlink';
      let status = registered ? 'unknown-target' : 'not-in-vault';
      let resolved = null;
      if (registered && targetConfig) {
        const info = await projectionInfo(destination, vaultPath, mode === 'symlink' ? source : null);
        resolved = info.resolved;
        if (info.ownedCopy) sourceHash ??= await hashDirectory(source, { includeExecutableBits: true });
        status = await projectionStatus(info, mode, destination, sourceHash);
      }

      projections.push({
        skillName,
        targetName,
        mode,
        source,
        destination,
        resolved,
        status,
      });
    }
  }

  return projections.sort((a, b) => a.skillName.localeCompare(b.skillName) || a.targetName.localeCompare(b.targetName));
}

async function detectTargets(vaultPath, targets, available, ownership) {
  available ??= new Set(Object.keys((await loadRegistry(vaultPath)).skills));
  const detected = {};
  const brokenLinks = [];
  const scans = new Map();
  for (const [targetName, targetConfig] of Object.entries(targets)) {
    const { scanPath, scanInfo } = await validateTargetRoot(targetConfig);
    if (!scans.has(scanPath)) {
      const links = [];
      const skills = scanInfo ? await findLocalSkills(scanPath, vaultPath, links, ownership) : [];
      scans.set(scanPath, { skills, links });
    }
    const { skills, links } = scans.get(scanPath);
    for (const link of links) brokenLinks.push({ target: targetName, ...link });
    detected[targetName] = skills.map((skill) => ({
      ...skill,
      in_vault: available.has(skill.name),
    }));
  }
  return { detected, brokenLinks };
}

function detectedSkillKey(skill) {
  return `${skill.name}\0${skill.path || '.'}`;
}

function pathInside(childPath, parentPath) {
  const relative = path.relative(parentPath, childPath);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function autoImportNewLocalSkills({ vaultPath, deviceId = defaultDeviceId() }) {
  const device = await loadLocalDevice(vaultPath, deviceId);
  // An interrupted sync can leave its link in place of a new skill. Put the folder back first, or this scan misses it
  // and the next one takes it for a folder the user never wanted to share.
  await recoverFilesystemPlan({ vaultPath, roots: approvedProjectionRoots(device) });
  return runAutoImport({ vaultPath, deviceId, device });
}

export async function previewSkillSync({ vaultPath, deviceId, discardLocalChanges }) {
  const available = await previewSkillNames(vaultPath);
  const device = await loadLocalDevice(vaultPath, deviceId, { ensure: false });
  const preview = { available, sourceHashes: new Map(), brokenLinks: [] };
  const { adopted, conflicts, replaceUnmanagedPaths } = await runAutoImport({ vaultPath, deviceId, device, preview });
  const plan = await planLinks({
    vaultPath, deviceId, device, preview, discardLocalChanges, replaceUnmanagedPaths,
    skipBlockedPaths: true,
  });
  const brokenLinks = remainingBrokenLinks(preview.brokenLinks, plan.operations);
  return { ...plan, autoImported: adopted, autoImportConflicts: conflicts, brokenLinks };
}

function remainingBrokenLinks(links, operations) {
  if (!links.length || !operations.length) return links;
  // Scan and install roots can be aliases. Resolve the parent without following the broken link.
  const entryPath = (file) => path.join(realpathOrResolve(path.dirname(file)), path.basename(file));
  const removed = new Set(operations
    .filter(({ change }) => change === 'replace' || change === 'remove')
    .map(({ destination }) => entryPath(destination)));
  return links.filter((link) => {
    let file = entryPath(link.path);
    while (file !== path.dirname(file)) {
      if (removed.has(file)) return false;
      file = path.dirname(file);
    }
    return true;
  });
}

async function runAutoImport({ vaultPath, deviceId, device, preview }) {
  const adopted = [];
  const conflicts = [];
  const adoptionConflicts = device.sharing ? [] : undefined;
  const replaceUnmanagedPaths = [];
  const seen = new Map();

  // Check every root before the first adoption changes the vault or the assignments.
  const { roots } = await groupTargetRoots(device.targets);
  for (const [targetName, targetConfig] of Object.entries(device.targets)) {
    const previous = device.detected?.[targetName];
    const eligible = targetConfig.auto_import && Array.isArray(previous);
    if (!eligible && !preview) continue;
    const { scanPath: scanRoot, targetPath: installRoot, scanInfo } = roots.get(targetName);
    const links = preview ? [] : undefined;
    const skills = scanInfo ? await findLocalSkills(scanRoot, vaultPath, links) : [];
    if (preview) {
      for (const link of links) preview.brokenLinks.push({ target: targetName, ...link });
    }
    if (!eligible) continue;
    const previousKeys = new Set(previous.map(detectedSkillKey));
    seen.set(targetName, new Set(skills.map(detectedSkillKey)));
    const canonicalScanRoot = await realpath(scanRoot).catch(() => scanRoot);
    const canonicalInstallRoot = await realpath(installRoot).catch(() => installRoot);

    for (const skill of skills) {
      if (skill.vendor || previousKeys.has(detectedSkillKey(skill))) continue;
      const scannedPath = path.resolve(scanRoot, skill.path || '.');
      const physicalScanPath = path.resolve(canonicalScanRoot, skill.path || '.');
      const sourcePath = path.join(installRoot, skill.name);
      if (scannedPath !== sourcePath && physicalScanPath !== path.join(canonicalInstallRoot, skill.name)) continue;
      const canonicalSource = await realpath(sourcePath).catch(() => null);
      if (!canonicalSource || !pathInside(canonicalSource, canonicalInstallRoot)) continue;
      if (await hasSymlinkBelowRoot(sourcePath, installRoot)) continue;
      const sourceInfo = await lstat(sourcePath).catch(() => null);
      if (!sourceInfo?.isDirectory() || sourceInfo.isSymbolicLink()) continue;
      const projection = await projectionInfo(sourcePath, vaultPath);
      if (projection.ownedSymlink || projection.ownedCopy) continue;

      // A skill with unreadable contents or that the vault refuses is reported like a conflict so the rest of the sync still runs.
      const comparison = await compareSkillToVault({
        vaultPath,
        sourcePath,
        name: skill.name,
        ensure: !preview,
      }).catch((error) => {
        const unreadable = ['EACCES', 'EPERM'].includes(error.code) && pathInside(error.path ?? '', sourcePath);
        if (!unreadable && error.code !== 'SKILLSYNC_CHECK_FAILED' && error.code !== 'SKILLSYNC_DECOMPOSED_NAME') throw error;
        const reason = unreadable ? `SkillSync is not allowed to read ${error.path}. Check its permissions.` : error.message;
        return { status: 'rejected', name: skill.name, reason };
      });
      if (comparison.status === 'rejected') {
        conflicts.push({ name: comparison.name, target: targetName, path: sourcePath, reason: comparison.reason });
        continue;
      }
      // Earlier adoptions in this preview exist only in memory.
      const planned = preview?.sourceHashes.get(comparison.name);
      const status = planned
        ? (comparison.sourceHash === planned ? 'identical' : 'different')
        : comparison.status;
      if (status === 'different') {
        conflicts.push({
          name: comparison.name,
          target: targetName,
          path: sourcePath,
        });
        continue;
      }

      const { name, sourceHash } = comparison;
      const targets = [targetName];
      const adoption = { name, target: targetName, status: status === 'identical' ? 'consolidated' : 'added' };
      if (preview) {
        if (status === 'new') {
          preview.sourceHashes.set(name, sourceHash);
          preview.available.add(name);
        }
        const before = new Set(assignedTargets(device, name));
        await applySkillAssignments(device, [name], targets, { adoptionConflicts });
        adoption.path = sourcePath;
        adoption.sharedTargets = assignedTargets(device, name).filter((target) => target !== targetName && !before.has(target));
      } else {
        await addSkillWithTargets({ vaultPath, sourcePath, name, deviceId, targets, adoptionConflicts });
      }
      replaceUnmanagedPaths.push(sourcePath);
      adopted.push(adoption);
    }
  }

  // An occupied sharing destination may have its own adoption result later in this scan.
  if (adoptionConflicts?.length) {
    const key = ({ target, name }) => `${target}\0${name}`;
    const reported = new Set([...adopted, ...conflicts].map(key));
    for (const conflict of adoptionConflicts) {
      if (!reported.has(key(conflict))) conflicts.push(conflict);
    }
  }
  return { adopted, conflicts, replaceUnmanagedPaths, seen };
}

/** Leaves out skills created after auto-adoption looked, so the next sync still treats them as new. */
export async function withoutLateSkills({ vaultPath, device, seen }) {
  const detected = {};
  for (const [targetName, skills] of Object.entries(device.detected)) {
    const known = seen.get(targetName);
    detected[targetName] = [];
    for (const skill of skills) {
      if (!known || known.has(detectedSkillKey(skill)) || await isManagedSkillPath({ vaultPath, device, targetName, skill })) {
        detected[targetName].push(skill);
      }
    }
  }
  return detected;
}

export async function hasSymlinkBelowRoot(childPath, rootPath) {
  const relative = path.relative(rootPath, childPath);
  if (!pathInside(childPath, rootPath)) {
    return true;
  }
  let current = rootPath;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (!info || info.isSymbolicLink()) return true;
  }
  return false;
}

export async function scanTargets({ vaultPath, deviceId = defaultDeviceId(), save = true }) {
  const inventoryRevision = save ? await readInventoryRevision(vaultPath) : undefined;
  const device = await loadLocalDevice(vaultPath, deviceId);
  const { detected, brokenLinks } = await detectTargets(vaultPath, device.targets);
  device.detected = detected;
  if (save) await saveLocalReportedDevice(vaultPath, device, { inventoryRevision });
  return { ...device, brokenLinks };
}

export async function isManagedSkillPath({ vaultPath, device, targetName, skill }, ownership) {
  const target = Object.hasOwn(device.targets, targetName) ? device.targets[targetName] : null;
  // Shared device reports omit private filesystem paths.
  if (!target?.path) return assignedTargets(device, skill.name).includes(targetName);
  const scanRoot = expandHome(target.scan_path || target.path);
  const detectedPath = path.resolve(scanRoot, skill.path || '.');
  const parent = path.dirname(detectedPath);
  const installRoot = expandHome(target.path);
  if (parent !== installRoot && realpathOrResolve(parent) !== realpathOrResolve(installRoot)) return false;
  if (ownership?.has(detectedPath)) return ownership.get(detectedPath);
  return isManagedProjection(detectedPath, vaultPath, skill.name);
}

async function isManagedProjection(detectedPath, vaultPath, name) {
  const info = await projectionInfo(detectedPath, vaultPath);
  if (info.ownedSymlink) return path.basename(info.resolved) === name;
  return info.ownedCopy && path.basename(detectedPath) === name;
}

export async function unmanagedSkillFolders({ vaultPath, targets, skills }) {
  if (!skills.length) return skills;
  const roots = new Set(Object.values(targets).map((target) => realpathOrResolve(expandHome(target.path))));
  if (!roots.size) return skills;
  const inTarget = new Map();
  const unmanaged = [];
  for (const skill of skills) {
    const parent = path.dirname(skill.path);
    if (!inTarget.has(parent)) inTarget.set(parent, roots.has(realpathOrResolve(parent)));
    // A renamed projection can still carry the original name in its frontmatter.
    if (inTarget.get(parent) && await isManagedProjection(skill.path, vaultPath, path.basename(skill.path))) continue;
    unmanaged.push(skill);
  }
  return unmanaged;
}

export async function inspectTargets({ vaultPath, deviceId = defaultDeviceId(), available }) {
  const device = await loadLocalDevice(vaultPath, deviceId, { ensure: false });
  available ??= new Set(await vaultSkillNames(vaultPath));
  const ownership = new Map();
  const { detected, brokenLinks } = await detectTargets(vaultPath, device.targets, available, ownership);
  const skills = [];
  for (const [targetName, entries] of Object.entries(detected)) {
    const previous = new Set((device.detected[targetName] || []).map(detectedSkillKey));
    for (const skill of entries) {
      skills.push({
        name: skill.name,
        target: targetName,
        path: skill.path,
        in_vault: skill.in_vault,
        managed: await isManagedSkillPath({ vaultPath, device, targetName, skill }, ownership),
        new: !previous.has(detectedSkillKey(skill)),
        ...(skill.vendor ? { vendor: skill.vendor } : {}),
      });
    }
  }
  skills.sort((left, right) => (
    left.name.localeCompare(right.name)
    || left.target.localeCompare(right.target)
    || left.path.localeCompare(right.path)
  ));
  return {
    version: 1,
    device_id: device.device_id,
    skills,
    brokenLinks,
  };
}

async function findLocalSkills(scanPath, vaultPath, brokenLinks, ownership) {
  const root = path.resolve(scanPath);
  async function reportBrokenLink(file) {
    if (!brokenLinks) return;
    const destination = await readlink(file).catch((error) => {
      if (error.code === 'ENOENT' || error.code === 'EINVAL') return null;
      throw error;
    });
    if (destination !== null) brokenLinks.push({ path: file, destination });
  }
  const vaultSkills = realpathOrResolve(path.join(vaultPath, 'skills'));
  const ancestors = new Set();
  const skills = [];

  // `vendor` is inherited from the nearest plugin bundle or Claude sync bucket above `current`.
  async function walk(current, vendor, symlink = false, parent) {
    const markerInfo = scanEntryInfo(path.join(current, 'SKILL.md'));
    // A marker under a shortcut already proves the shortcut leads to a directory.
    if (symlink && !markerInfo) {
      const info = scanEntryInfo(current);
      if (!info) await reportBrokenLink(current);
      if (!info?.isDirectory()) return;
    }
    const canonical = realpathOrResolve(current);
    if (ancestors.has(canonical)) return;

    if (markerInfo?.isFile()) {
      const linked = path.dirname(canonical) === vaultSkills;
      const marker = !linked && lstatSync(current).isDirectory()
        ? await ownedCopyMarker(current, vaultPath)
        : null;
      const name = linked ? path.basename(canonical) : marker?.skill || await readSkillName(current, markerInfo.size);
      assertSafePathSegment(name, `Detected skill name at ${current}`);
      // Only a read-only report reuses these observations. Mutations must recheck the path.
      if (ownership && parent) {
        if (symlink && linked && path.basename(current) === name) {
          const link = symlinkInfo(current, vaultPath, { scanned: { canonical, vaultSkills, parent } });
          ownership.set(current, link?.skillName === name);
        } else if (!symlink && !linked) {
          ownership.set(current, Boolean(marker));
        }
      }
      skills.push({
        name,
        path: path.relative(root, current).split(path.sep).join(path.posix.sep) || '.',
        // SkillSync's own projections are never vendor skills, wherever they live.
        ...(vendor && !linked && !marker ? { vendor } : {}),
      });
      return;
    }

    // Stop cycles without hiding distinct paths to the same skill.
    ancestors.add(canonical);
    const entries = current === root
      ? await readdir(current, { withFileTypes: true })
      : readdirSync(current, { withFileTypes: true });
    const childVendor = vendor ?? (current === root ? undefined : vendorOfFolder(current, entries));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const child = path.join(current, entry.name);
      if (entry.name === 'SKILL.md') {
        if (!markerInfo && entry.isSymbolicLink()) await reportBrokenLink(child);
        continue;
      }
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        await walk(child, childVendor, entry.isSymbolicLink(), canonical);
      }
    }
    ancestors.delete(canonical);
  }

  await walk(root);
  return skills.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function scanEntryInfo(filePath) {
  try {
    return statSync(filePath, { throwIfNoEntry: false });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

function copyDriftError(destination) {
  return blockedPathError(`Managed copy has local changes: ${destination}. Review it or run skillsync sync --discard-local-changes.`);
}

async function copyState({ destination, marker, sourceHash, fresh }) {
  const expectedHash = marker?.source_hash || sourceHash || null;
  const hashType = typeof expectedHash === 'string' ? expectedHash.split(':', 1)[0] : null;
  const localHash = await hashDirectory(destination, {
    fresh,
    exclude: [OWNERSHIP_MARKER],
    includeExecutableBits: hashType === 'sha256-exec' || hashType === 'sha256-exec-v2',
    legacy: hashType === 'sha256' || hashType === 'sha256-exec',
  });
  return {
    localHash,
    expectedHash,
    drifted: !expectedHash || localHash !== expectedHash,
  };
}

// A shortcut to beta can pass through alpha/../beta. Record each link the
// assigned shortcuts depend on, excluding the shortcuts themselves.
function shortcutDependencies(vaultPath, device) {
  const dependencies = new Map();
  const skills = realpathOrResolve(path.join(vaultPath, 'skills'));
  for (const [skill, targets] of Object.entries(device.installed)) {
    assertSafePathSegment(skill, 'Skill name');
    for (const name of targets) {
      const target = device.targets[name];
      if (!target?.path || target.mode === 'copy') continue;
      const shortcut = path.join(expandHome(target.path), skill);
      const source = path.join(skills, skill);
      if (reachablePath(shortcut) !== source) continue;
      recordShortcutLinks(shortcut, source, dependencies);
    }
  }
  return dependencies;
}

function recordShortcutLinks(shortcut, source, dependencies) {
  const pending = [shortcut];
  while (pending.length) {
    const current = pending.pop();
    const entry = lstatSync(current, { bigint: true });
    if (!entry.isSymbolicLink()) continue;
    if (current !== shortcut) {
      const key = `${entry.dev}:${entry.ino}`;
      if (dependencies.has(key)) continue;
      dependencies.set(key, shortcut);
    }
    const linked = readlinkSync(current);
    const parent = path.dirname(current);
    if (current === shortcut && linked === path.relative(realpathSync.native(parent), source)) continue;
    // lstat follows links before a slash. Inspect each component before
    // the filesystem follows it, preserving ".." after a directory link.
    let prefix = path.isAbsolute(linked) ? '' : parent;
    for (const part of linked.split(path.sep)) {
      if (!part || part === '.') continue;
      prefix += path.sep + part;
      if (part !== '..') pending.push(prefix);
    }
  }
}

function projectionRemovalCheck({ vaultPath, device, registry, preview, discardLocalChanges = false }) {
  let dependencies;
  let ignoredPaths;
  return async (destination, retained) => {
    const info = await projectionInfo(destination, vaultPath);
    if (!info.ownedCopy) {
      if (!info.ownedSymlink || retained(path.basename(info.resolved))) return false;
      if (!info.reachable) return true;
      dependencies ??= shortcutDependencies(vaultPath, device);
      const { dev, ino } = lstatSync(destination, { bigint: true });
      const shortcut = dependencies.get(`${dev}:${ino}`);
      if (shortcut) {
        throw blockedPathError(`Removing ${destination} would break the assigned shortcut ${shortcut}. Move the shortcut aside and run skillsync sync to install a direct link.`);
      }
      return true;
    }
    // Only a copy missing its original hash needs the registry hash during a preview.
    const name = path.basename(destination);
    let sourceHash = registry?.skills[name]?.hash ?? preview?.sourceHashes.get(name);
    if (!info.copyMarker.source_hash && !sourceHash && preview?.available.has(name)) {
      ignoredPaths ??= await ignoredSkillPaths(vaultPath);
      sourceHash = await hashSyncedDirectory(vaultPath, path.join('skills', name), ignoredPaths.get(name) ?? []);
    }
    const { drifted } = await copyState({
      destination,
      fresh: true,
      marker: info.copyMarker,
      sourceHash,
    });
    if (drifted && !discardLocalChanges) throw copyDriftError(destination);
    return true;
  };
}

function realpathOrResolve(targetPath) {
  try {
    return realpathSync.native(targetPath);
  } catch (error) {
    if (error.code === 'ENOENT') return path.resolve(targetPath);
    throw error;
  }
}

function reachablePath(targetPath) {
  try {
    return realpathSync.native(targetPath);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

function symlinkInfo(targetPath, vaultPath, { expectedSource, scanned }) {
  try {
    const canonical = scanned?.canonical ?? reachablePath(targetPath);
    // A working shortcut satisfies the assignment. Only a change needs proof of ownership.
    if (expectedSource && canonical
      && (canonical === expectedSource || canonical === realpathOrResolve(expectedSource))) {
      return { resolved: canonical, reachable: true, matchesSource: true };
    }
    const linked = readlinkSync(targetPath);
    const vaultSkills = path.resolve(vaultPath, 'skills');
    const canonicalVaultSkills = scanned?.vaultSkills ?? realpathOrResolve(vaultSkills);
    // Resolve the physical parent first. An alias in the link text belongs
    // to the user even if it ultimately reaches the vault.
    const parent = path.dirname(targetPath);
    const firstHop = path.resolve(scanned?.parent ?? realpathOrResolve(parent), linked);
    const inVault = (file) => [vaultSkills, canonicalVaultSkills].includes(path.dirname(file));
    let direct;
    if (path.normalize(linked) === linked) {
      if (inVault(firstHop) && (!canonical || inVault(canonical))) direct = canonical ?? firstHop;
      // Older releases wrote relative links from the configured target alias.
      if (!canonical && !direct) {
        const legacy = path.resolve(parent, linked);
        if (inVault(legacy)) direct = legacy;
      }
    }
    // An assignment can repair an old link to a deleted skill, even if its name has changed.
    const deletedSource = Boolean(direct && !canonical && !lstatSync(direct, { throwIfNoEntry: false }));
    const skill = direct && (deletedSource || scanned !== undefined || scanEntryInfo(path.join(direct, 'SKILL.md'))?.isFile());
    return {
      resolved: canonical ?? direct ?? firstHop,
      reachable: Boolean(canonical),
      skillName: skill ? path.basename(direct) : null,
      deletedSource,
    };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function projectionStatus(info, mode, destination, sourceHash) {
  if (!info.exists) return 'missing';
  if (info.matchesSource) return 'ok';
  if (info.ownedCopy) {
    const { drifted, localHash } = await copyState({ destination, marker: info.copyMarker, sourceHash });
    if (drifted) return 'drifted';
    if (mode !== 'copy') return 'wrong-mode';
    return localHash === sourceHash && info.copyMarker.source_hash === sourceHash ? 'ok' : 'outdated';
  }
  if (!info.ownedSymlink && !info.deletedSource) return 'unmanaged';
  return mode === 'symlink' ? 'wrong-source' : 'wrong-mode';
}

async function projectionInfo(targetPath, vaultPath, symlinkSource) {
  const info = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  const link = info?.isSymbolicLink() ? symlinkInfo(targetPath, vaultPath, { expectedSource: symlinkSource }) : null;
  let ownedSymlink = Boolean(link?.skillName);
  if (ownedSymlink && link.skillName !== path.basename(targetPath)) {
    // Compare the links themselves. Different shortcuts can point at the same skill.
    ownedSymlink = info.nlink === 1n
      && (await aliasesOfSkillEntry(path.dirname(targetPath), info, [link.skillName])).length > 0;
  }
  const copyMarker = info?.isDirectory() ? await ownedCopyMarker(targetPath, vaultPath) : null;
  return {
    exists: Boolean(info),
    matchesSource: Boolean(link?.matchesSource),
    ownedSymlink,
    deletedSource: Boolean(link?.deletedSource),
    ownedCopy: Boolean(copyMarker),
    copyMarker,
    reachable: Boolean(link?.reachable),
    resolved: link?.resolved || null,
  };
}

async function ownedCopyMarker(targetPath, vaultPath) {
  const markerPath = path.join(targetPath, OWNERSHIP_MARKER);
  try {
    const info = lstatSync(markerPath, { throwIfNoEntry: false });
    if (!info?.isFile()) return null;
    const marker = JSON.parse(await readFileForScan(markerPath, info.size, 'utf8'));
    return marker?.skill === path.basename(targetPath)
      && typeof marker?.vault === 'string'
      && path.resolve(marker.vault) === path.resolve(vaultPath)
      ? marker
      : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function listDevices(vaultPath, { only } = {}) {
  const deviceIds = new Set();
  for (const directory of ['devices', 'state', 'globals/assignments']) {
    const directoryPath = path.join(vaultPath, directory);
    await mkdir(directoryPath, { recursive: true });
    for (const file of await readdir(directoryPath)) {
      // Match the spelling in the directory even on a case-insensitive filesystem.
      if (only !== undefined && file !== `${only}.json`) continue;
      if (file.endsWith('.json')) deviceIds.add(file.slice(0, -'.json'.length));
    }
  }
  if (deviceIds.size) await ensureVault(vaultPath);
  const devices = [];
  for (const deviceId of deviceIds) {
    devices.push(await loadDevice(vaultPath, deviceId, { ensure: false }));
  }
  return devices.sort((a, b) => String(a.display_name).localeCompare(String(b.display_name)));
}
