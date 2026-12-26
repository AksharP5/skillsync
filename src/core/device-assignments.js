import { chmod, lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { assertSafePathSegment, expandHome, readJson, readOptionalFile, writeAtomic, writePrivateJson } from './fs.js';
import { beginInventoryUpdate, recordInventoryPublication } from './git.js';

export const GLOBAL_INSTALL_TARGET = 'global';
export const ANTIGRAVITY_TARGET_NAME = 'antigravity';
export const ANTIGRAVITY_TARGET_PATHS = [
  '~/.gemini/config/skills',
  '~/.gemini/antigravity/skills',
];

export function isAntigravityTargetSync(name, targetPath) {
  if (typeof name === 'string' && name.toLowerCase() === ANTIGRAVITY_TARGET_NAME) return true;
  if (typeof targetPath !== 'string' || !targetPath) return false;
  const resolved = path.resolve(expandHome(targetPath));
  return ANTIGRAVITY_TARGET_PATHS.some((candidate) => path.resolve(expandHome(candidate)) === resolved);
}

export function isGlobalInstallTarget(target) {
  return target === GLOBAL_INSTALL_TARGET || target === '@global';
}

export function assignedTargets(device, skillName) {
  const installed = device?.installed;
  return installed && Object.hasOwn(installed, skillName) ? installed[skillName] : [];
}

export function skillAssignmentTargets(device, skillName, globalSkills) {
  const assignedGlobally = globalSkills
    ? globalSkills.has(skillName)
    : device?.global_installed?.includes(skillName);
  return [
    ...(assignedGlobally ? ['global'] : []),
    ...assignedTargets(device, skillName),
  ].sort();
}

export function normalizeInstalled(installed) {
  if (!installed || typeof installed !== 'object') return {};
  return Object.fromEntries(Object.entries(installed)
    .map(([skillName, targets]) => [
      skillName,
      [...new Set((Array.isArray(targets) ? targets : []).filter((target) => !isGlobalInstallTarget(target)))].sort(),
    ])
    .filter(([, targets]) => targets.length));
}

export function normalizeGlobalInstalled(device) {
  const names = new Set(Array.isArray(device?.global_installed) ? device.global_installed : []);
  if (Array.isArray(device?.globalInstalled)) {
    for (const name of device.globalInstalled) names.add(name);
  }
  for (const [skillName, targets] of Object.entries(device?.installed || {})) {
    if (Array.isArray(targets) && targets.some(isGlobalInstallTarget)) names.add(skillName);
  }
  return [...names].sort();
}

export function nonNegativeInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

export function normalizeDesiredState(value, deviceId) {
  return {
    version: 1,
    device_id: deviceId,
    generation: nonNegativeInteger(value?.generation ?? value?.desired_generation),
    installed: normalizeInstalled(value?.installed),
    global_installed: normalizeGlobalInstalled(value),
  };
}

/** Merges two edits of one device's assignments. Returns null for a file written by an older release. */
export function mergeDesiredStates(base, ours, theirs, deviceId) {
  if ([base, ours, theirs].some((value) => value && (value.version !== 1 || hasLegacyDeviceReport(value)))) return null;
  const [before, first, second] = [base, ours, theirs].map((value) => normalizeDesiredState(value, deviceId));
  // What both sides have stays. What only one side has was added there, unless the other side removed it.
  const mergeNames = (previous, left, right) => [...new Set([...left, ...right])]
    .filter((name) => (left.includes(name) && right.includes(name)) || !previous.includes(name));
  const skills = [...new Set([...Object.keys(first.installed), ...Object.keys(second.installed)])];
  return normalizeDesiredState({
    generation: nextDesiredGeneration(Math.max(first.generation, second.generation), deviceId),
    installed: Object.fromEntries(skills.map((skillName) => [skillName, mergeNames(
      ...[before, first, second].map((state) => assignedTargets(state, skillName)),
    )])),
    global_installed: mergeNames(before.global_installed, first.global_installed, second.global_installed),
  }, deviceId);
}

export function normalizeTargets(targets, { defaultAutoImport = true } = {}) {
  if (!targets || typeof targets !== 'object') return {};
  return Object.fromEntries(Object.entries(targets).map(([name, target]) => [
    name,
    {
      path: target.path,
      mode: isAntigravityTargetSync(name, target.path) ? 'copy' : (target.mode || 'symlink'),
      ...(target.scan_path ? { scan_path: target.scan_path } : {}),
      auto_import: typeof target.auto_adopt === 'boolean'
        ? target.auto_adopt
        : typeof target.auto_import === 'boolean'
          ? target.auto_import
          : defaultAutoImport,
    },
  ]));
}

export function hasLegacyDeviceReport(value) {
  return Boolean(value && [
    'display_name', 'last_seen', 'applied_generation', 'targets', 'detected', 'instructions',
  ].some((key) => Object.hasOwn(value, key)));
}

export function legacyReportedStateFromManifest(value, deviceId) {
  if (!hasLegacyDeviceReport(value)) return null;
  const targets = normalizeTargets(value.targets, { defaultAutoImport: false });
  return {
    version: 1,
    device_id: deviceId,
    display_name: value.display_name || value.device_id || deviceId,
    applied_generation: nonNegativeInteger(value.applied_generation),
    // The owning device still needs these paths to initialize its private state.
    targets: Object.fromEntries(Object.entries(targets).map(([name, { auto_import, ...target }]) => [
      name, { ...target, auto_adopt: auto_import },
    ])),
    detected: value.detected || {},
    instructions: value.instructions || {},
  };
}

export function nextDesiredGeneration(generation, deviceId) {
  const next = nonNegativeInteger(generation) + 1;
  if (!Number.isSafeInteger(next)) {
    throw new Error(`Cannot change skill assignments for device ${deviceId}: desired generation ${generation} has no safe successor.`);
  }
  return next;
}

function assertDeviceObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

export function assertDeviceState(value) {
  assertDeviceObject(value, 'Device state');
  if (value.installed !== undefined) {
    assertDeviceObject(value.installed, 'installed');
    for (const [skillName, targets] of Object.entries(value.installed)) {
      assertSafePathSegment(skillName, 'Skill name');
      if (!Array.isArray(targets)) throw new Error(`Assignment for ${skillName} must be an array`);
      for (const target of targets) assertSafePathSegment(target, 'Target name');
    }
  }
  for (const field of ['global_installed', 'globalInstalled']) {
    if (value[field] === undefined) continue;
    if (!Array.isArray(value[field])) throw new Error(`${field} must be an array`);
    for (const name of value[field]) assertSafePathSegment(name, 'Skill name');
  }
  if (value.detected !== undefined) {
    assertDeviceObject(value.detected, 'detected');
    for (const [target, skills] of Object.entries(value.detected)) {
      assertSafePathSegment(target, 'Target name');
      if (!Array.isArray(skills)) throw new Error(`Detected skills for ${target} must be an array`);
      for (const skill of skills) {
        assertDeviceObject(skill, 'Detected skill');
        assertSafePathSegment(skill.name, 'Skill name');
      }
    }
  }
  if (value.instructions !== undefined) {
    assertDeviceObject(value.instructions, 'instructions');
    if (value.instructions.agents !== undefined) {
      assertDeviceObject(value.instructions.agents, 'instructions.agents');
    }
  }
}

export async function readDeviceState(filePath) {
  try {
    const value = await readJson(filePath);
    assertDeviceState(value);
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Cannot read device state at ${filePath}: ${error.message}`, { cause: error });
  }
}

// Callers hold the vault reference lock through publication and rollback.
export async function writeDeviceState(vaultPath, updates, { publishesInventory = true } = {}) {
  const snapshots = await Promise.all(updates.map(async (update) => {
    const previous = await readOptionalFile(update.filePath);
    const previousValue = previous === null ? null : JSON.parse(previous.toString('utf8'));
    const unchanged = isDeepStrictEqual(previousValue, update.value);
    let mode;
    if (!unchanged && previous !== null && update.write !== writePrivateJson) {
      const info = await lstat(update.filePath);
      if (info.isFile()) mode = info.mode & 0o777;
    }
    return { ...update, previous, unchanged, mode };
  }));
  const attempted = [];
  if (publishesInventory) await beginInventoryUpdate(vaultPath);
  try {
    for (const update of snapshots) {
      if (update.unchanged) {
        if (update.write !== writePrivateJson) continue;
        const info = await lstat(update.filePath);
        if (info.isFile() && info.nlink === 1) {
          await chmod(path.dirname(update.filePath), 0o700);
          await chmod(update.filePath, 0o600);
          continue;
        }
      }
      // A private write can fail its permission check after replacing the file.
      attempted.push(update);
      await update.write(update.filePath, update.value, { mode: update.mode });
    }
    if (publishesInventory) await recordInventoryPublication(vaultPath);
  } catch (error) {
    const rollbackErrors = [];
    // Never restore an earlier revision, including when report restoration fails.
    if (publishesInventory) {
      await beginInventoryUpdate(vaultPath).catch((failure) => rollbackErrors.push(failure));
    }
    for (const { filePath, previous, write, mode } of attempted.reverse()) {
      try {
        if (isDeepStrictEqual(await readOptionalFile(filePath), previous)) continue;
        if (previous === null) await rm(filePath, { force: true });
        else await writeAtomic(filePath, previous, { mode, private: write === writePrivateJson });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (publishesInventory && !rollbackErrors.length) {
      await recordInventoryPublication(vaultPath).catch((failure) => rollbackErrors.push(failure));
    }
    if (rollbackErrors.length) {
      throw new AggregateError([error, ...rollbackErrors],
        `${error.message}\nDevice state rollback also failed: ${rollbackErrors.map((failure) => failure.message).join('; ')}`);
    }
    throw error;
  }
}
