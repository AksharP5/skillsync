import { createHash } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { assertSafePathSegment, readJson, writeJson, writePrivateJson } from './fs.js';
import { commandExists, gitPrivatePath, run, withVaultReferences } from './git.js';
import { acquireDirectoryLease } from './lease.js';

const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const PROVIDERS = {
  codex: {
    label: 'Codex',
    command: 'codex',
    ui: 'Codex /plugins',
    uninstall: 'codex plugin remove',
    directory: [],
    // Runtime plugins that Codex bundles and updates itself.
    unmanagedMarketplaces: new Set(['openai-bundled', 'openai-primary-runtime']),
    list: listCodexPlugins,
    installMissing: installCodexPlugins,
    update: null,
  },
  claude: {
    label: 'Claude Code',
    command: 'claude',
    ui: 'Claude Code /plugin',
    uninstall: 'claude plugin uninstall',
    directory: ['claude'],
    // Plugins loaded from ~/.claude/skills/*/.claude-plugin exist only on their own device.
    unmanagedMarketplaces: new Set(['skills-dir']),
    list: listClaudePlugins,
    installMissing: installClaudePlugins,
    update: updateClaudePlugins,
  },
};

/**
 * Whether a vault path is a device's plugin report. A report from another device, possibly a newer
 * client, is untrusted input: reads skip it when unreadable, and pushes never introduce a bad one.
 */
export function isPluginReportPath(relative) {
  const directory = path.posix.dirname(relative);
  return relative.endsWith('.json') && Object.values(PROVIDERS)
    .some((provider) => directory === path.posix.join('plugins', ...provider.directory, 'state'));
}

export function pluginProvider(agent) {
  if (!Object.hasOwn(PROVIDERS, agent)) {
    throw new Error(`Unknown plugin agent: ${agent}. Use ${Object.keys(PROVIDERS).join(' or ')}`);
  }
  return PROVIDERS[agent];
}

function pluginRoot(vaultPath, agent) {
  return path.join(vaultPath, 'plugins', ...pluginProvider(agent).directory);
}

function pluginFile(vaultPath, agent, directory, name, label) {
  return path.join(pluginRoot(vaultPath, agent), directory, `${assertSafePathSegment(name, label)}.json`);
}

export function pluginProfilePath(vaultPath, profile, agent = 'codex') {
  return pluginFile(vaultPath, agent, 'profiles', profile, 'Plugin profile');
}

export function pluginAssignmentPath(vaultPath, deviceId, agent = 'codex') {
  return pluginFile(vaultPath, agent, 'assignments', deviceId, 'Device ID');
}

export function pluginStatePath(vaultPath, deviceId, agent = 'codex') {
  return pluginFile(vaultPath, agent, 'state', deviceId, 'Device ID');
}

// 0.14.0 rewrites profiles without unknown fields, so removals live beside them.
export function removedPluginsPath(vaultPath, profile, agent = 'codex') {
  return pluginFile(vaultPath, agent, 'removed', profile, 'Plugin profile');
}

export function normalizePluginSelector(value) {
  if (typeof value !== 'string') throw new Error('Plugin selector must be a string');
  const separator = value.lastIndexOf('@');
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error(`Plugin selector must use plugin@marketplace: ${value}`);
  }
  assertSafePathSegment(value.slice(0, separator), 'Plugin name');
  assertSafePathSegment(value.slice(separator + 1), 'Plugin marketplace');
  return value;
}

function selectorMarketplace(selector) {
  return selector.slice(selector.lastIndexOf('@') + 1);
}

function isMarketplaceSource(source) {
  return typeof source === 'string' && source.trim() !== '';
}

// Persisted names use the same locale-independent code-unit order as profile selectors.
function comparePluginNames(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

// Sources let a device that lacks a third-party marketplace add it before installing.
function normalizeMarketplaces(plugins, value = {}) {
  if (!isPlainObject(value)) {
    throw new Error('Plugin marketplaces must map marketplace names to sources');
  }
  const used = new Set(plugins.map(selectorMarketplace));
  return Object.fromEntries(Object.entries(value)
    .filter(([name]) => used.has(name))
    .map(([name, source]) => {
      if (!isMarketplaceSource(source)) {
        throw new Error(`Plugin marketplace source must be a non-empty string: ${name}`);
      }
      return [assertSafePathSegment(name, 'Plugin marketplace'), source];
    })
    .sort(([left], [right]) => comparePluginNames(left, right)));
}

function normalizeSelectors(plugins) {
  return [...new Set(plugins.map(normalizePluginSelector))].sort();
}

function profileWithPlugins(profile, selectors, marketplaces = profile.marketplaces) {
  const plugins = normalizeSelectors(selectors);
  return {
    ...profile,
    plugins,
    ...(profile.provider === 'claude' && { marketplaces: normalizeMarketplaces(plugins, marketplaces) }),
  };
}

function normalizeProfile(value, profile, agent) {
  if (!isPlainObject(value)) {
    throw new Error(`Invalid plugin profile: ${profile}`);
  }
  const expectedName = assertSafePathSegment(profile, 'Plugin profile');
  const name = assertSafePathSegment(value.name || profile, 'Plugin profile');
  if (name !== expectedName) {
    throw new Error(`Plugin profile name does not match its file: ${name} != ${expectedName}`);
  }
  const selectors = Array.isArray(value.plugins) ? value.plugins : [];
  return profileWithPlugins({
    version: 1,
    name,
    provider: agent,
    auto_adopt: value.auto_adopt === true,
  }, selectors, value.marketplaces);
}

export function pluginProfileHash(profile) {
  return `sha256:${createHash('sha256').update(JSON.stringify(profile)).digest('hex')}`;
}

export async function savePluginProfile({
  vaultPath,
  name,
  plugins,
  marketplaces,
  autoAdopt = false,
  agent = 'codex',
}) {
  const profile = normalizeProfile({ name, plugins, marketplaces, auto_adopt: autoAdopt }, name, agent);
  return writePluginProfile(vaultPath, profile);
}

async function writePluginProfile(vaultPath, profile) {
  await writeJson(pluginProfilePath(vaultPath, profile.name, profile.provider), profile);
  return profile;
}

export async function setPluginProfileAutoAdopt({ vaultPath, name, enabled, agent = 'codex' }) {
  const profile = await loadPluginProfile(vaultPath, name, agent);
  return writePluginProfile(vaultPath, { ...profile, auto_adopt: enabled === true });
}

export async function loadPluginProfile(vaultPath, name, agent = 'codex') {
  const profile = await readJson(pluginProfilePath(vaultPath, name, agent), null);
  if (!profile) throw new Error(`Plugin profile not found: ${name}`);
  return normalizeProfile(profile, name, agent);
}

async function pluginFileNames(directory) {
  const files = await readdir(directory).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return files.filter((name) => name.endsWith('.json')).sort().map((file) => file.slice(0, -'.json'.length));
}

export async function listPluginProfiles(vaultPath, agent = 'codex') {
  const directory = path.join(pluginRoot(vaultPath, agent), 'profiles');
  const profiles = [];
  for (const name of await pluginFileNames(directory)) {
    profiles.push(await loadPluginProfile(vaultPath, name, agent));
  }
  return profiles;
}

export async function loadRemovedPlugins(vaultPath, profile, agent = 'codex') {
  const removed = await readJson(removedPluginsPath(vaultPath, profile, agent), null);
  return Array.isArray(removed?.plugins) ? removed.plugins.map(normalizePluginSelector) : [];
}

export async function saveRemovedPlugins({ vaultPath, profile, plugins, agent = 'codex' }) {
  const filePath = removedPluginsPath(vaultPath, profile, agent);
  const selectors = normalizeSelectors(plugins);
  if (!selectors.length) {
    await rm(filePath, { force: true });
    return;
  }
  await writeJson(filePath, { version: 1, profile, plugins: selectors });
}

export async function assignPluginProfile({ vaultPath, deviceId, profile, agent = 'codex' }) {
  await loadPluginProfile(vaultPath, profile, agent);
  const assignment = {
    version: 1,
    device_id: assertSafePathSegment(deviceId, 'Device ID'),
    profile: assertSafePathSegment(profile, 'Plugin profile'),
  };
  await writeJson(pluginAssignmentPath(vaultPath, deviceId, agent), assignment);
  return assignment;
}

export async function loadPluginAssignment(vaultPath, deviceId, agent = 'codex') {
  const assignment = await readJson(pluginAssignmentPath(vaultPath, deviceId, agent), null);
  if (!assignment) return null;
  const expectedDeviceId = assertSafePathSegment(deviceId, 'Device ID');
  const assignedDeviceId = assertSafePathSegment(
    assignment.device_id || deviceId,
    'Device ID',
  );
  if (assignedDeviceId !== expectedDeviceId) {
    throw new Error(
      `Plugin assignment device does not match its file: ${assignedDeviceId} != ${expectedDeviceId}`,
    );
  }
  return {
    version: 1,
    device_id: assignedDeviceId,
    profile: assertSafePathSegment(assignment.profile, 'Plugin profile'),
  };
}

export async function listPluginAssignments(vaultPath, agent = 'codex') {
  const directory = path.join(pluginRoot(vaultPath, agent), 'assignments');
  const assignments = [];
  for (const deviceId of await pluginFileNames(directory)) {
    const assignment = await loadPluginAssignment(vaultPath, deviceId, agent);
    if (assignment) assignments.push(assignment);
  }
  return assignments;
}

function normalizeInstalledPlugin(plugin, label) {
  if (!isPlainObject(plugin)) throw new Error(`Invalid installed ${label} plugin`);
  let selector = plugin.pluginId;
  if (!selector) {
    const name = plugin.name;
    const marketplace = plugin.marketplaceName || plugin.marketplace;
    if (typeof name !== 'string' || typeof marketplace !== 'string') {
      throw new Error(`Invalid installed ${label} plugin`);
    }
    selector = `${name}@${marketplace}`;
  }
  selector = normalizePluginSelector(selector);
  const separator = selector.lastIndexOf('@');
  return {
    selector,
    name: selector.slice(0, separator),
    marketplace: selector.slice(separator + 1),
    version: typeof plugin.version === 'string' ? plugin.version : null,
    enabled: plugin.enabled !== false,
    auth_policy: plugin.authPolicy || plugin.auth_policy || plugin.authentication_policy || null,
  };
}

export function normalizePluginList(payload, agent = 'codex') {
  const { label } = pluginProvider(agent);
  if (!Array.isArray(payload?.installed)) {
    throw new Error(`Invalid ${label} plugin inventory`);
  }
  return payload.installed
    .map((plugin) => normalizeInstalledPlugin(plugin, label))
    .sort((a, b) => a.selector.localeCompare(b.selector));
}

// The forms `claude plugin marketplace add` accepts. Directory and file sources exist only on their
// device, and the CLI cannot reproduce a custom manifest path or sparse checkout.
function marketplaceSource({ source, repo, url, ref, path: manifestPath, sparsePaths }) {
  if (manifestPath !== undefined && (source === 'github' || source === 'git')) return null;
  if (sparsePaths?.length) return null;
  const location = source === 'github' ? repo : source === 'git' || source === 'url' ? url : null;
  if (!isMarketplaceSource(location)) return null;
  return typeof ref === 'string' && ref ? `${location}#${ref}` : location;
}

/**
 * Parses `claude plugin list --json` and `claude plugin marketplace list --json`. `installed` holds
 * every user-scope plugin on this device; `portable: false` marks the ones another device could not
 * install. `marketplaces` maps each configured marketplace to its portable source, or null.
 * `checkouts` is Claude's own record of marketplace sources, which also lists sparse checkouts.
 */
export function normalizeClaudePluginList(plugins, marketplaces, checkouts = {}) {
  if (!Array.isArray(plugins) || !Array.isArray(marketplaces)) {
    throw new Error('Invalid Claude Code plugin inventory');
  }
  const warnings = [];
  const sources = new Map();
  for (const marketplace of marketplaces) {
    const name = marketplace?.name;
    try {
      assertSafePathSegment(name, 'Plugin marketplace');
    } catch {
      warnings.push(`Skipped Claude Code plugin marketplace with an unsupported name: ${String(name)}`);
      continue;
    }
    const recorded = Object.hasOwn(checkouts, name) ? checkouts[name]?.source : undefined;
    sources.set(name, marketplaceSource({
      ...marketplace,
      path: marketplace.path ?? recorded?.path,
      sparsePaths: marketplace.sparsePaths ?? recorded?.sparsePaths,
    }));
  }
  const installed = [];
  // Project, local, managed, claude.ai-synced and session plugins are owned elsewhere.
  for (const plugin of plugins.filter((entry) => entry?.scope === 'user')) {
    if (typeof plugin.id !== 'string') throw new Error('Invalid installed Claude Code plugin');
    let normalized;
    try {
      normalized = normalizeInstalledPlugin({ pluginId: plugin.id, version: plugin.version, enabled: plugin.enabled }, 'Claude Code');
    } catch {
      warnings.push(`Skipped Claude Code plugin with an unsupported name: ${plugin.id}`);
      continue;
    }
    installed.push({
      ...normalized,
      portable: !PROVIDERS.claude.unmanagedMarketplaces.has(normalized.marketplace)
        && sources.get(normalized.marketplace) !== null,
    });
  }
  return {
    installed: installed.sort((a, b) => a.selector.localeCompare(b.selector)),
    marketplaces: Object.fromEntries([...sources].sort(([left], [right]) => left.localeCompare(right))),
    warnings,
  };
}

function isPortable(plugin, agent) {
  return plugin.portable !== false && !pluginProvider(agent).unmanagedMarketplaces.has(plugin.marketplace);
}

export function importablePluginSelectors(plugins, agent = 'codex') {
  return plugins
    .filter((plugin) => plugin.enabled && isPortable(plugin, agent))
    .map((plugin) => plugin.selector)
    .sort();
}

function reportedPlugin({ selector, name, marketplace, enabled }) {
  return { selector, name, marketplace, enabled };
}

function reportedMarketplaces(installed, marketplaces) {
  const used = new Set(installed.map(({ marketplace }) => marketplace));
  return Object.fromEntries(Object.entries(marketplaces)
    .filter(([name, source]) => used.has(name) && isMarketplaceSource(source))
    .sort(([left], [right]) => comparePluginNames(left, right)));
}

/**
 * The profile a device should apply: its stored plugins, plus, with auto-adoption, every portable
 * plugin that an assigned device reports, minus removed plugins. `states` come from
 * `listPluginStates`, which has already validated them.
 */
export function effectivePluginProfile(profile, {
  assignments = [],
  states = [],
  deviceId = null,
  installed = null,
  marketplaces = {},
  removed = [],
} = {}) {
  const agent = profile.provider || 'codex';
  const normalized = normalizeProfile(profile, profile.name, agent);
  const plugins = new Set(normalized.plugins);
  const sources = new Map(Object.entries(normalized.marketplaces || {}));
  const stateByDevice = new Map(states.map((state) => [state.device_id, state]));
  for (const assignment of normalized.auto_adopt ? assignments : []) {
    if (assignment.profile !== normalized.name) continue;
    // Read this device's live inventory the way other devices read its report.
    const report = assignment.device_id === deviceId && Array.isArray(installed)
      ? { installed, marketplaces: reportedMarketplaces(installed.filter((plugin) => isPortable(plugin, agent)), marketplaces) }
      : stateByDevice.get(assignment.device_id);
    for (const plugin of report?.installed || []) {
      if (plugin.enabled && isPortable(plugin, agent)) plugins.add(plugin.selector);
    }
    for (const [name, source] of Object.entries(report?.marketplaces || {})) {
      // A local inspection maps local-folder marketplaces to null.
      if (isMarketplaceSource(source) && !sources.has(name)) sources.set(name, source);
    }
  }
  for (const selector of removed) plugins.delete(selector);
  return profileWithPlugins(normalized, [...plugins], Object.fromEntries(sources));
}

/**
 * Reads every device's plugin report and validates its structure once, so callers get well-typed
 * reports. A report from another device may be malformed or come from a newer client: an unreadable
 * report is skipped and an invalid field is dropped, each described in `warnings`.
 */
export async function listPluginStates(vaultPath, agent = 'codex', warnings = []) {
  const directory = path.join(pluginRoot(vaultPath, agent), 'state');
  const states = [];
  for (const deviceId of await pluginFileNames(directory)) {
    const raw = await readJson(path.join(directory, `${deviceId}.json`)).catch(() => undefined);
    const state = parsePluginReport(raw, deviceId, agent, warnings);
    if (state) states.push(state);
  }
  return states;
}

function parsePluginReport(raw, deviceId, agent, warnings) {
  const { label } = pluginProvider(agent);
  if (!isPlainObject(raw) || raw.device_id !== deviceId) {
    warnings.push(`Skipped the unreadable ${label} plugin report for ${deviceId}`);
    return null;
  }
  const ignore = (field) => warnings.push(`Ignored invalid ${field} in the ${label} plugin report for ${deviceId}`);
  const text = (field) => {
    if (raw[field] == null || typeof raw[field] === 'string') return raw[field] ?? null;
    ignore(field);
    return null;
  };
  const list = (field, parse) => {
    if (raw[field] == null) return [];
    if (!Array.isArray(raw[field])) {
      ignore(field);
      return [];
    }
    return raw[field].flatMap((entry) => {
      try {
        return [parse(entry)];
      } catch {
        ignore(`${field} entry`);
        return [];
      }
    });
  };
  const marketplaces = isPlainObject(raw.marketplaces ?? {}) ? Object.entries(raw.marketplaces ?? {}) : [];
  if (!isPlainObject(raw.marketplaces ?? {})) ignore('marketplaces');
  return {
    version: 1,
    device_id: deviceId,
    provider: agent,
    profile: text('profile'),
    profile_hash: text('profile_hash'),
    applied_profile: text('applied_profile'),
    applied_profile_hash: text('applied_profile_hash'),
    installed: list('installed', (entry) => reportedPlugin(normalizeInstalledPlugin(entry, label))),
    marketplaces: Object.fromEntries(marketplaces.filter(([name, source]) => {
      const valid = isMarketplaceSource(source) && isSafeSegment(name);
      if (!valid) ignore('marketplaces entry');
      return valid;
    })),
    missing: list('missing', normalizePluginSelector),
    disabled: list('disabled', normalizePluginSelector),
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeSegment(value) {
  try {
    assertSafePathSegment(value);
    return true;
  } catch {
    return false;
  }
}

export async function loadPluginState(vaultPath, deviceId, agent = 'codex') {
  const state = await readJson(pluginStatePath(vaultPath, deviceId, agent), null);
  if (!state) return null;
  const expectedDeviceId = assertSafePathSegment(deviceId, 'Device ID');
  if (state.device_id !== expectedDeviceId) {
    throw new Error(
      `Plugin state device does not match its file: ${state.device_id || 'unknown'} != ${expectedDeviceId}`,
    );
  }
  return state;
}

/**
 * Removes a plugin from the device's assigned profile and records it as removed, so auto-adoption
 * does not bring it back while other devices still have it installed. Nothing is uninstalled.
 */
export async function removePluginFromProfile({ vaultPath, deviceId, selector, agent = 'codex' }) {
  const { label } = pluginProvider(agent);
  const target = normalizePluginSelector(selector);
  const assignment = await loadPluginAssignment(vaultPath, deviceId, agent);
  if (!assignment) throw new Error(`${deviceId} has no ${label} plugin profile`);
  const profile = await loadPluginProfile(vaultPath, assignment.profile, agent);
  const [assignments, states, removed] = await Promise.all([
    listPluginAssignments(vaultPath, agent),
    listPluginStates(vaultPath, agent),
    loadRemovedPlugins(vaultPath, profile.name, agent),
  ]);
  if (!effectivePluginProfile(profile, { assignments, states, removed }).plugins.includes(target)) {
    throw new Error(`${target} is not in the ${profile.name} ${label} plugin profile`);
  }
  const assigned = new Set(assignments
    .filter((entry) => entry.profile === profile.name)
    .map((entry) => entry.device_id));
  const installedOn = states
    .filter((state) => assigned.has(state.device_id)
      && state.installed.some((plugin) => plugin.selector === target))
    .map((state) => state.device_id);
  const remaining = profile.plugins.filter((plugin) => plugin !== target);
  await writePluginProfile(vaultPath, profileWithPlugins(profile, remaining));
  await saveRemovedPlugins({ vaultPath, profile: profile.name, plugins: [...removed, target], agent });
  return { profile: profile.name, installedOn };
}

async function listCodexPlugins(runCommand) {
  const { stdout } = await runCommand(
    'codex',
    ['plugin', 'list', '--json'],
    { timeoutMs: 30_000 },
  );
  return { installed: normalizePluginList(JSON.parse(stdout)) };
}

async function listClaudePlugins(runCommand, { claudeConfigDir = defaultClaudeConfigDir() } = {}) {
  const [plugins, marketplaces, checkouts] = await Promise.all([
    runCommand('claude', ['plugin', 'list', '--json'], { timeoutMs: 30_000 }),
    runCommand('claude', ['plugin', 'marketplace', 'list', '--json'], { timeoutMs: 30_000 }),
    // The list commands omit sparse checkouts. A failed read cannot establish portability.
    readJson(path.join(claudeConfigDir, 'plugins', 'known_marketplaces.json'), {}),
  ]);
  if (!isPlainObject(checkouts)) throw new Error('Invalid Claude Code marketplace checkout inventory');
  return normalizeClaudePluginList(JSON.parse(plugins.stdout), JSON.parse(marketplaces.stdout), checkouts);
}

function defaultClaudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude');
}

export async function inspectPlugins({
  agent = 'codex',
  commandAvailable = commandExists,
  runCommand = run,
  claudeConfigDir,
} = {}) {
  const { label, command, list } = pluginProvider(agent);
  if (!await commandAvailable(command)) {
    return { available: false, installed: [], error: `${label} CLI is not installed` };
  }
  try {
    return { available: true, ...await list(runCommand, { claudeConfigDir }), error: null };
  } catch (error) {
    return {
      available: false,
      installed: [],
      error: error.message.includes('timed out')
        ? `${label} plugin inspection timed out`
        : `Could not inspect ${label} plugins on this device`,
    };
  }
}

// Claude Code refuses to run a marketplace-declared command without a person confirming it.
function needsApproval(error) {
  return /shownCommand|command_source_|entry_helper_/.test(`${error.stdout || ''}\n${error.message}`);
}

async function installCodexPlugins({ missing, runCommand }) {
  const failures = new Map();
  for (const selector of missing) {
    await runCommand(
      'codex',
      ['plugin', 'add', selector, '--json'],
      { timeoutMs: 60_000 },
    ).catch(() => {
      failures.set(selector, 'install or authenticate it from Codex /plugins');
    });
  }
  return failures;
}

// The plugin's marketplace as this device has it configured: its source, null for a device-only
// source, or false when it is not configured.
function configuredMarketplace(inspection, selector) {
  const marketplace = selectorMarketplace(selector);
  return Object.hasOwn(inspection.marketplaces ?? {}, marketplace) ? inspection.marketplaces[marketplace] : false;
}

// Inspection uses null for device-only sources and omits marketplaces it did not list.
function matchesMarketplaceSource(configured, expected) {
  return configured !== null && (expected === undefined || configured === expected);
}

async function installClaudePlugins({ missing, profile, inspection, runCommand }) {
  const failures = new Map();
  const configured = new Map(Object.entries(inspection.marketplaces));
  const expected = new Map(Object.entries(profile.marketplaces));
  const unavailable = new Map();
  for (const selector of missing) {
    const marketplace = selectorMarketplace(selector);
    const source = expected.get(marketplace);
    const currentSource = configured.get(marketplace);
    if (!unavailable.has(marketplace)) {
      if (PROVIDERS.claude.unmanagedMarketplaces.has(marketplace)) {
        unavailable.set(marketplace, `the ${marketplace} marketplace is managed locally by Claude Code; remove this plugin from the shared profile`);
      } else if (currentSource !== undefined && !matchesMarketplaceSource(currentSource, source)) {
        const reason = source
          ? `the ${marketplace} marketplace on this device comes from ${currentSource || 'a local folder'}, not ${source}`
          : `the ${marketplace} marketplace on this device comes from a local folder or another device-only source; configure a portable source for ${marketplace} in Claude Code`;
        unavailable.set(marketplace, reason);
      } else if (source && currentSource === undefined) {
        const added = await runCommand(
          'claude',
          ['plugin', 'marketplace', 'add', source, '--json'],
          { timeoutMs: 120_000 },
        ).then(() => true, () => false);
        if (added) configured.set(marketplace, source);
        else unavailable.set(marketplace, `could not add the ${marketplace} plugin marketplace from ${source}`);
      }
    }
    if (unavailable.has(marketplace)) {
      failures.set(selector, unavailable.get(marketplace));
      continue;
    }
    await runCommand(
      'claude',
      ['plugin', 'install', selector, '--scope', 'user', '--json'],
      { timeoutMs: 120_000 },
    ).catch((error) => {
      failures.set(selector, needsApproval(error)
        ? 'it needs approval in Claude Code /plugin'
        : 'install or authenticate it from Claude Code /plugin');
    });
  }
  return failures;
}

function claudePluginUpdateTargets(profile, inspection) {
  const configured = new Map(Object.entries(inspection.marketplaces));
  const expected = new Map(Object.entries(profile.marketplaces));
  const marketplaces = [...expected]
    .filter(([name, source]) => !PROVIDERS.claude.unmanagedMarketplaces.has(name)
      && matchesMarketplaceSource(configured.get(name), source))
    .map(([name]) => name);
  const installed = new Set(inspection.installed
    .filter((plugin) => isPortable(plugin, 'claude')
      && matchesMarketplaceSource(configured.get(plugin.marketplace), expected.get(plugin.marketplace)))
    .map(({ selector }) => selector));
  return {
    marketplaces,
    plugins: profile.plugins.filter((selector) => installed.has(selector)),
  };
}

// Third-party marketplaces do not auto-update unless the user opts in from /plugin, so refresh the
// profile's marketplaces and update its plugins through Claude Code's own CLI.
async function updateClaudePlugins({ marketplaces, plugins, runCommand, deadline }) {
  const errors = [];
  const commands = [
    ...marketplaces.map((marketplace) => ({
      args: ['plugin', 'marketplace', 'update', marketplace, '--json'],
      failure: () => `Could not refresh the ${marketplace} plugin marketplace`,
    })),
    ...plugins.map((selector) => ({
      args: ['plugin', 'update', selector, '--scope', 'user', '--json'],
      failure: (error) => `Could not update ${selector}; ${needsApproval(error)
        ? 'it needs approval in Claude Code /plugin'
        : 'update it from Claude Code /plugin'}`,
    })),
  ];
  for (const { args, failure } of commands) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      errors.push('Stopped updating Claude Code plugins at the time limit; the rest update next time');
      break;
    }
    await runCommand('claude', args, { timeoutMs: Math.min(120_000, remaining) })
      .catch((error) => errors.push(failure(error)));
  }
  return errors;
}

async function pluginUpdateRoot(vaultPath, agent) {
  const directory = `${pluginProvider(agent).command}-update`;
  return await gitPrivatePath(vaultPath, 'plugins', directory)
    || path.join(vaultPath, '.skillsync-local', 'plugins', directory);
}

async function readUpdateState(root) {
  const state = await readJson(path.join(root, 'state.json'), null).catch(() => null);
  return {
    updated_at: typeof state?.updated_at === 'string' ? state.updated_at : null,
    update_errors: Array.isArray(state?.update_errors) ? state.update_errors : [],
  };
}

function updateFailurePath(localPath) {
  return path.join(path.dirname(localPath), `${path.basename(localPath, '.json')}-update-failure.json`);
}

async function readUpdateFailure(localPath, legacyFailure) {
  const failure = await readJson(updateFailurePath(localPath)).catch(() => undefined);
  return failure === null || typeof failure === 'string' ? failure : legacyFailure;
}

/**
 * Keeps this device's plugins current, at most once a day. Runs after a sync has released the
 * apply lock, under its own lease so that two syncs do not update at once, and within `deadlineMs`.
 * `targets` comes from `syncPlugins`. Returns null when nothing ran.
 */
export async function updatePlugins({
  vaultPath,
  agent,
  targets,
  runCommand = run,
  now = Date.now(),
  deadlineMs = 10 * 60 * 1000,
}) {
  const provider = pluginProvider(agent);
  if (!provider.update || !targets) return null;
  const localPath = await localPluginStatePath(vaultPath, agent);
  const local = await readLocalPluginState(localPath);
  const previousFailure = await readUpdateFailure(localPath, local.update_failure);
  // Runs after the sync has pushed, so a failure here is recorded and reported, never thrown.
  const recordFailure = async (failure) => {
    if (failure !== previousFailure) {
      // A daily update can overlap a sync, which owns the install failures and warnings.
      await writePrivateJson(updateFailurePath(localPath), failure).catch(() => {});
    }
    return failure ? { errors: [failure], errorsChanged: failure !== previousFailure } : null;
  };
  try {
    const root = await pluginUpdateRoot(vaultPath, agent);
    const release = await acquireDirectoryLease(root, { label: `${provider.label} plugin update` })
      .catch((error) => {
        if (/already (running|starting)/.test(error.message)) return null;
        throw error;
      });
    if (!release) return null;
    try {
      const previous = await readUpdateState(root);
      // Also due when plugins were never updated, since the difference is then NaN.
      if (now - Date.parse(previous.updated_at) < UPDATE_INTERVAL_MS) return null;
      const errors = await provider.update({ ...targets, runCommand, deadline: Date.now() + deadlineMs });
      await writePrivateJson(path.join(root, 'state.json'), {
        version: 1, updated_at: new Date(now).toISOString(), update_errors: errors,
      });
      // Only a completed update step clears a recorded failure, so a recurring one stays visible.
      await recordFailure(null);
      return { errors, errorsChanged: !isDeepStrictEqual(errors, previous.update_errors) };
    } finally {
      await release();
    }
  } catch (error) {
    // Lease files carry random IDs; drop them so a repeated failure reads as the same failure.
    const message = error.message.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>');
    return recordFailure(`Could not run the daily plugin update: ${message}`);
  }
}

async function localPluginStatePath(vaultPath, agent) {
  const file = `${pluginProvider(agent).command}.json`;
  return await gitPrivatePath(vaultPath, 'plugins', file)
    || path.join(vaultPath, '.skillsync-local', 'plugins', file);
}

/**
 * This device's private plugin state, never synced: installs that failed for a profile version,
 * the warnings from the last sync, and when plugins were last updated and what failed then.
 */
export async function loadLocalPluginState(vaultPath, agent = 'codex') {
  const localPath = await localPluginStatePath(vaultPath, agent);
  const [local, update] = await Promise.all([
    readLocalPluginState(localPath),
    readUpdateState(await pluginUpdateRoot(vaultPath, agent)),
  ]);
  const updateFailure = await readUpdateFailure(localPath, local.update_failure);
  return {
    failed: local.failed,
    warnings: local.warnings,
    updated_at: update.updated_at,
    update_errors: [...(updateFailure ? [updateFailure] : []), ...update.update_errors],
  };
}

async function readLocalPluginState(filePath) {
  const state = await readJson(filePath, null).catch(() => null);
  return {
    failed: isPlainObject(state?.failed) ? state.failed : {},
    warnings: Array.isArray(state?.warnings) ? state.warnings : [],
    // Keep reading failures recorded by clients that shared this file with the updater.
    update_failure: typeof state?.update_failure === 'string' ? state.update_failure : null,
  };
}

export function pluginProfileStatus(profile, installed) {
  const desired = profile?.plugins || [];
  const bySelector = new Map((installed ?? []).map((plugin) => [plugin.selector, plugin]));
  const missing = desired.filter((selector) => !bySelector.has(selector));
  const disabled = desired.filter((selector) => bySelector.get(selector)?.enabled === false);
  const profileHash = profile ? pluginProfileHash(profile) : null;
  const applied = profile && installed && !missing.length && !disabled.length;
  return {
    profile_hash: profileHash,
    applied_profile: applied ? profile.name : null,
    applied_profile_hash: applied ? profileHash : null,
    missing,
    disabled,
  };
}

function pluginReport({ agent, deviceId, assignment, profile, inspection }) {
  const inventory = (inspection?.installed ?? [])
    .filter((plugin) => isPortable(plugin, agent))
    .map(reportedPlugin)
    .sort((left, right) => comparePluginNames(left.selector, right.selector));
  return {
    version: 1,
    device_id: assertSafePathSegment(deviceId, 'Device ID'),
    provider: agent,
    profile: assignment?.profile || null,
    ...pluginProfileStatus(profile, inspection?.installed),
    installed: inventory,
    ...(inspection && agent === 'claude' && { marketplaces: reportedMarketplaces(inventory, inspection.marketplaces) }),
  };
}

/**
 * Writes this device's report under the references lease that other report writers hold,
 * rereading the file under it. With `repairOnly`, writes only if the file is still unreadable.
 */
async function publishPluginReport(vaultPath, report, { repairOnly = false } = {}) {
  const { device_id: deviceId, provider: agent } = report;
  await withVaultReferences(vaultPath, async () => {
    const current = await loadPluginState(vaultPath, deviceId, agent).then((state) => ({ state }), () => null);
    if (repairOnly ? current : isDeepStrictEqual(current?.state, report)) return;
    await writeJson(pluginStatePath(vaultPath, deviceId, agent), report);
  });
}

/**
 * Installs the plugins missing from this device's assigned profile, then publishes the device's
 * report. Never uninstalls. Returns null without running the agent CLI when the device is unassigned.
 * An install that failed for the current profile is only retried when `retryFailed` is set, so the
 * daemon does not repeat it every cycle while a manual sync still can. Updates are not run here:
 * pass the returned `updateTargets` to `updatePlugins` once the apply lock is released.
 */
export async function syncPlugins({
  vaultPath,
  deviceId,
  agent = 'codex',
  retryFailed = false,
  commandAvailable = commandExists,
  runCommand = run,
  claudeConfigDir,
} = {}) {
  const provider = pluginProvider(agent);
  const warnings = [];
  // Older clients reject a vault holding invalid JSON, so an unreadable report of our own is
  // replaced with a valid one: a fresh report, or the unavailable status when there is none.
  let ownReportUnreadable = false;
  const previousState = await loadPluginState(vaultPath, deviceId, agent).catch(() => {
    ownReportUnreadable = true;
    return null;
  });
  const rewrote = `Rewrote this device's unreadable ${provider.label} plugin report`;
  const assignment = await loadPluginAssignment(vaultPath, deviceId, agent);
  if (!assignment) {
    if (!ownReportUnreadable) return null;
    await publishPluginReport(vaultPath, pluginReport({ agent, deviceId }), { repairOnly: true });
    return { provider: agent, available: false, errors: [rewrote], errorsChanged: true };
  }
  let profile = null;
  try {
    profile = await loadPluginProfile(vaultPath, assignment.profile, agent);
  } catch (error) {
    warnings.push(error.message);
  }

  let inspection = await inspectPlugins({ agent, commandAvailable, runCommand, claudeConfigDir });
  warnings.push(...inspection.warnings || []);
  const localPath = await localPluginStatePath(vaultPath, agent);
  const local = await readLocalPluginState(localPath);
  let effectiveProfile = () => null;
  if (profile) {
    const stored = profile;
    const [assignments, states, removed] = await Promise.all([
      stored.auto_adopt ? listPluginAssignments(vaultPath, agent) : [],
      stored.auto_adopt ? listPluginStates(vaultPath, agent, warnings) : [],
      loadRemovedPlugins(vaultPath, stored.name, agent),
    ]);
    effectiveProfile = ({ available, installed, marketplaces }) => effectivePluginProfile(stored, {
      assignments,
      states,
      deviceId,
      installed: available ? installed : null,
      marketplaces,
      removed,
    });
  }
  profile = effectiveProfile(inspection);
  let profileHash = profile ? pluginProfileHash(profile) : null;
  // A failure stands until the profile or this device's marketplace for the plugin changes.
  // Entries written before marketplace_source existed depend on the profile alone.
  const failed = new Map(Object.entries(local.failed)
    .filter(([selector, failure]) => failure?.profile_hash === profileHash && profile?.plugins.includes(selector)
      && (!inspection.available || !Object.hasOwn(failure, 'marketplace_source')
        || failure.marketplace_source === configuredMarketplace(inspection, selector))));
  const installErrors = [];
  if (profile && inspection.available) {
    const installed = new Set(inspection.installed.map((plugin) => plugin.selector));
    const missing = profile.plugins
      .filter((selector) => !installed.has(selector) && (retryFailed || !failed.has(selector)));
    if (missing.length) {
      const failures = await provider.installMissing({ missing, profile, inspection, runCommand });
      inspection = await inspectPlugins({ agent, commandAvailable, runCommand, claudeConfigDir });
      // A new install can bring the first plugin from a marketplace, which adds its source.
      if (inspection.available) {
        profile = effectiveProfile(inspection);
        const hash = pluginProfileHash(profile);
        if (hash !== profileHash) failed.clear();
        profileHash = hash;
      }
      for (const selector of missing) failed.delete(selector);
      for (const [selector, reason] of failures) {
        failed.set(selector, { profile_hash: profileHash, reason, marketplace_source: configuredMarketplace(inspection, selector) });
        installErrors.push(`Could not install ${selector}; ${reason}`);
      }
    }
  }
  for (const plugin of inspection.installed) failed.delete(plugin.selector);
  if (ownReportUnreadable) warnings.push(rewrote);

  const inspectionErrors = inspection.error ? [inspection.error] : [];
  const nextLocal = {
    ...local,
    failed: Object.fromEntries(failed),
    warnings: [...new Set([...inspectionErrors, ...warnings])],
  };
  // Lets the daemon log a problem once instead of every cycle.
  const errorsChanged = !isDeepStrictEqual(nextLocal, local);
  if (errorsChanged) await writePrivateJson(localPath, { version: 1, ...nextLocal });
  const { available } = inspection;
  const report = pluginReport({ agent, deviceId, assignment, profile, inspection: available ? inspection : undefined });
  // Without a live inspection, only replace an unreadable report.
  if (available || ownReportUnreadable) await publishPluginReport(vaultPath, report, { repairOnly: !available });
  return {
    ...(available ? report : previousState || report),
    available,
    errors: [...new Set([...inspectionErrors, ...installErrors, ...warnings])],
    failed: nextLocal.failed,
    errorsChanged,
    ...(available && provider.update && profile && {
      updateTargets: claudePluginUpdateTargets(profile, inspection),
    }),
  };
}
