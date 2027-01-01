import { createHash } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { assertSafePathSegment, readJson, writeJson, writePrivateJson } from './fs.js';
import { commandExists, gitPrivatePath, run, withVaultReferences } from './git.js';
import { acquireDirectoryLease } from './lease.js';

const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_RETRY_MS = 60 * 60 * 1000;
const INVENTORY_REUSE_MS = 24 * 60 * 60 * 1000;
const RECENT_INVENTORY_MS = 5 * 60 * 1000;
const INSPECTION_TIMEOUT_MS = 30_000;
// Codex downloads its whole plugin catalog when its own cache is old, which can take minutes.
const SLOW_INSPECTION_TIMEOUT_MS = 5 * 60 * 1000;

const PROVIDERS = {
  codex: {
    label: 'Codex',
    cacheVersion: 1,
    command: 'codex',
    ui: 'Codex /plugins',
    uninstall: 'codex plugin remove',
    directory: [],
    // Runtime plugins that Codex bundles and updates itself.
    unmanagedMarketplaces: new Set(['openai-bundled', 'openai-primary-runtime']),
    list: listCodexPlugins,
    inventoryInputs: codexInventoryInputs,
    installMissing: installCodexPlugins,
    update: null,
  },
  claude: {
    label: 'Claude Code',
    // Older inventories, warnings and install failures can contain private marketplace URLs.
    cacheVersion: 2,
    command: 'claude',
    ui: 'Claude Code /plugin',
    uninstall: 'claude plugin uninstall',
    directory: ['claude'],
    // Claude lists built-ins and local skill folders as user plugins, but neither is portable.
    unmanagedMarketplaces: new Set(['builtin', 'skills-dir']),
    list: listClaudePlugins,
    inventoryInputs: claudeInventoryInputs,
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

function pluginAssignmentPath(vaultPath, deviceId, agent = 'codex') {
  return pluginFile(vaultPath, agent, 'assignments', deviceId, 'Device ID');
}

export function pluginStatePath(vaultPath, deviceId, agent = 'codex') {
  return pluginFile(vaultPath, agent, 'state', deviceId, 'Device ID');
}

// 0.14.0 rewrites profiles without unknown fields, so removals live beside them.
function removedPluginsPath(vaultPath, profile, agent = 'codex') {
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

// Profiles and reports reach every device, so a source must work there and carry no credentials.
export function isMarketplaceSource(source) {
  if (typeof source !== 'string' || /[\s\\?\x00-\x1f]/.test(source)) return false;
  const [location, ref, extra] = source.split('#');
  if (extra !== undefined || (ref !== undefined && !/^[\w./-]+$/.test(ref))) return false;
  if (/^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}\/?$)[\w.-]+\/?$/i.test(location)) return true;
  if (/^\w[\w.-]*@[\w.-]+:\/?[\w.-][\w./-]*$/.test(location)) return true;
  if (!/^(?:https?|ssh):\/\/[^/]+\/[^/]/i.test(location) || !URL.canParse(location)) return false;
  const { protocol, username, password, hostname, pathname } = new URL(location);
  return Boolean(hostname && pathname !== '/' && !password
    && (!username || (protocol === 'ssh:' && /^[\w.-]+$/.test(username))));
}

// GitHub shorthand, HTTPS and SSH name the same repository.
function canonicalSource(source) {
  if (/^https?:\/\//i.test(source)) source = new URL(source).href;
  const github = /^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?(#.*)?$/i.exec(source);
  return github ? `${github[1].toLowerCase()}${github[2] ?? ''}` : source;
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
    // Absent sources can be supplied by another device. A rejected source must stay blocked.
    .map(([name, source]) => [name, isMarketplaceSource(source) ? source : null])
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

function marketplaceProblems(profile) {
  return Object.entries(profile.marketplaces ?? {}).filter(([, source]) => source === null)
    .map(([name]) => `The ${name} marketplace in ${profile.name} has an unsupported source. Re-import the profile with a portable source.`);
}

async function writePluginProfile(vaultPath, profile) {
  const problems = marketplaceProblems(profile);
  if (problems.length) throw new Error(problems.join('\n'));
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
    enabled: plugin.enabled !== false,
    auth_policy: plugin.authPolicy || plugin.auth_policy || plugin.authentication_policy || null,
  };
}

export function normalizePluginList(payload) {
  const { label } = PROVIDERS.codex;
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
  if (typeof location !== 'string') return null;
  const value = typeof ref === 'string' && ref ? `${location}#${ref}` : location;
  return isMarketplaceSource(value) ? value : null;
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
      normalized = normalizeInstalledPlugin({ pluginId: plugin.id, enabled: plugin.enabled }, 'Claude Code');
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
 * plugin that an assigned device reports, minus removed plugins. A marketplace name can mean another
 * repository on another device, so a plugin from there is not adopted and `warnings` says so.
 * `states` come from `listPluginStates`, which has already validated them.
 */
export function effectivePluginProfile(profile, {
  assignments = [],
  states = [],
  deviceId = null,
  installed = null,
  marketplaces = {},
  removed = [],
  warnings = [],
} = {}) {
  const agent = profile.provider || 'codex';
  const normalized = normalizeProfile(profile, profile.name, agent);
  const excluded = new Set(removed);
  const plugins = new Set(normalized.plugins.filter((selector) => !excluded.has(selector)));
  const sources = new Map(Object.entries(normalized.marketplaces || {}));
  const stateByDevice = new Map(states.map((state) => [state.device_id, state]));
  const offer = (offered) => {
    for (const [name, source] of Object.entries(offered)) {
      // A local inspection maps local-folder marketplaces to null.
      if (isMarketplaceSource(source) && !sources.has(name)) sources.set(name, source);
    }
  };
  const reports = [];
  for (const assignment of normalized.auto_adopt ? assignments : []) {
    if (assignment.profile !== normalized.name) continue;
    const report = assignment.device_id === deviceId && Array.isArray(installed)
      ? { installed, marketplaces }
      : stateByDevice.get(assignment.device_id);
    const portable = (report?.installed || []).filter((plugin) => plugin.enabled
      && !excluded.has(plugin.selector) && isPortable(plugin, agent));
    reports.push({ reporter: assignment.device_id, portable, offered: report?.marketplaces || {} });
  }
  // A source some device installs from outranks one that is only configured.
  for (const { portable, offered } of reports) offer(reportedMarketplaces(portable, offered));
  // A peer with only removed or disabled plugins cannot choose the repository.
  if (normalized.auto_adopt && installed) offer(marketplaces);
  for (const { reporter, portable, offered: reportedSources } of reports) {
    const offered = new Map(Object.entries(reportedSources));
    for (const { selector, marketplace } of portable) {
      if (plugins.has(selector) || sources.get(marketplace) === null) continue;
      const reported = offered.get(marketplace);
      if (matchesMarketplaceSource(reported, sources.get(marketplace))) plugins.add(selector);
      else if (!reported) {
        warnings.push(`Did not adopt ${selector} from ${reporter} because its ${marketplace} marketplace source is missing`);
      } else {
        warnings.push(`Did not adopt ${selector} from ${reporter}; its ${marketplace} marketplace is ${reported}, not ${sources.get(marketplace)}`);
      }
    }
  }
  const effective = profileWithPlugins(normalized, [...plugins], Object.fromEntries(sources));
  warnings.push(...marketplaceProblems(effective));
  return effective;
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
  const invalidSources = raw.marketplaces !== undefined && !isPlainObject(raw.marketplaces);
  const marketplaces = invalidSources ? [] : Object.entries(raw.marketplaces ?? {});
  if (invalidSources) ignore('marketplaces');
  const installed = list('installed', (entry) => reportedPlugin(normalizeInstalledPlugin(entry, label)));
  const rejected = new Set();
  const sources = Object.fromEntries(marketplaces.filter(([name, source]) => {
    if (isMarketplaceSource(source) && isSafeSegment(name)) return true;
    ignore('marketplaces entry');
    rejected.add(name);
    return false;
  }));
  const portable = invalidSources && agent === 'claude' ? [] : installed.filter(({ marketplace }) => !rejected.has(marketplace));
  return {
    version: 1,
    device_id: deviceId,
    provider: agent,
    profile: text('profile'),
    profile_hash: text('profile_hash'),
    applied_profile: portable.length === installed.length ? text('applied_profile') : null,
    applied_profile_hash: portable.length === installed.length ? text('applied_profile_hash') : null,
    installed: portable,
    marketplaces: sources,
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
  // A removal that was interrupted can leave the plugin stored in the profile.
  const effective = effectivePluginProfile(profile, { assignments, states, removed });
  if (![...effective.plugins, ...profile.plugins].includes(target)) {
    throw new Error(`${target} is not in the ${profile.name} ${label} plugin profile`);
  }
  const assigned = new Set(assignments
    .filter((entry) => entry.profile === profile.name)
    .map((entry) => entry.device_id));
  const installedOn = states
    .filter((state) => assigned.has(state.device_id)
      && state.installed.some((plugin) => plugin.selector === target))
    .map((state) => state.device_id);
  const excluded = new Set([...removed, target]);
  const remaining = profileWithPlugins(profile, profile.plugins.filter((plugin) => !excluded.has(plugin)));
  await saveRemovedPlugins({ vaultPath, profile: profile.name, plugins: [...excluded], agent });
  // A legacy profile can still contain private URLs. The removal record takes
  // effect immediately, but only rewrite the profile once it is safe to publish.
  if (!marketplaceProblems(remaining).length) await writePluginProfile(vaultPath, remaining);
  return { profile: profile.name, installedOn };
}

async function listCodexPlugins(runCommand, { timeoutMs }) {
  const { stdout } = await runCommand('codex', ['plugin', 'list', '--json'], { timeoutMs });
  return { installed: normalizePluginList(JSON.parse(stdout)) };
}

async function listClaudePlugins(runCommand, { claudeConfigDir = defaultClaudeConfigDir(), timeoutMs }) {
  const [plugins, marketplaces, checkouts] = await Promise.all([
    runCommand('claude', ['plugin', 'list', '--json'], { timeoutMs }),
    runCommand('claude', ['plugin', 'marketplace', 'list', '--json'], { timeoutMs }),
    // The list commands omit sparse checkouts. A failed read cannot establish portability.
    readJson(path.join(claudeConfigDir, 'plugins', 'known_marketplaces.json'), {}),
  ]);
  if (!isPlainObject(checkouts)) throw new Error('Invalid Claude Code marketplace checkout inventory');
  return normalizeClaudePluginList(JSON.parse(plugins.stdout), JSON.parse(marketplaces.stdout), checkouts);
}

function defaultClaudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude');
}

// Listing reports unreadable files, so a fingerprint only needs to change with them.
const contentsOf = (file) => readFile(file, 'utf8').catch((error) => error.code);

// The files each CLI rewrites when a person installs, removes, enables or disables a plugin.
async function codexInventoryInputs() {
  const home = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  const cache = path.join(home, 'plugins', 'cache');
  const names = (directory) => readdir(directory).then((entries) => entries.sort(), () => []);
  return [
    await contentsOf(path.join(home, 'config.toml')),
    ...await Promise.all((await names(cache)).map(async (name) => [name, await names(path.join(cache, name))])),
  ];
}

async function claudeInventoryInputs({ claudeConfigDir = defaultClaudeConfigDir() }) {
  const files = ['settings.json', 'plugins/installed_plugins.json', 'plugins/known_marketplaces.json'];
  const contents = await Promise.all(files.map((file) => contentsOf(path.join(claudeConfigDir, file))));
  // Claude Code refreshes these times without changing which plugins are installed.
  return contents.map((content) => content.replace(/"lastUpdated": *"[^"]*"/g, ''));
}

async function inventoryFingerprint(agent, options) {
  const inputs = await pluginProvider(agent).inventoryInputs(options);
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

async function inventoryPath(vaultPath, agent) {
  const localPath = await localPluginStatePath(vaultPath, agent);
  return path.join(path.dirname(localPath), `${path.basename(localPath, '.json')}-inventory.json`);
}

async function readInventory({ vaultPath, agent, commandAvailable, claudeConfigDir, now, allowExpired = false }) {
  if (!await commandAvailable(pluginProvider(agent).command)) return null;
  const stored = await readJson(await inventoryPath(vaultPath, agent), null).catch(() => null);
  const age = now - Date.parse(stored?.inspected_at);
  if (stored?.version !== pluginProvider(agent).cacheVersion || !Array.isArray(stored.installed)
    || !(age >= 0 && (allowExpired || age < INVENTORY_REUSE_MS))) return null;
  if (agent === 'claude' && (!isPlainObject(stored.marketplaces)
    || Object.values(stored.marketplaces).some((source) => source !== null && !isMarketplaceSource(source)))) return null;
  if (stored.fingerprint !== await inventoryFingerprint(agent, { claudeConfigDir })) return null;
  const { installed, marketplaces, warnings } = stored;
  return { inspection: { available: true, installed, marketplaces, warnings, error: null }, age };
}

async function inspectAndRemember({ vaultPath, agent, claudeConfigDir, now, forStatus = false, ...options }) {
  // Taken first, so a change made during a slow listing is noticed next time.
  const fingerprint = await inventoryFingerprint(agent, { claudeConfigDir });
  const inspection = await inspectPlugins({ agent, claudeConfigDir, ...options });
  if (inspection.available) {
    const { installed, marketplaces, warnings } = inspection;
    await writePrivateJson(await inventoryPath(vaultPath, agent), {
      version: pluginProvider(agent).cacheVersion, inspected_at: new Date(now).toISOString(), fingerprint, installed, marketplaces, warnings,
    }).catch((error) => {
      if (!forStatus) throw error;
      inspection.warnings = [...(warnings || []), `Could not save the plugin list: ${error.message}`];
    });
  }
  return inspection;
}

/**
 * Lists plugins with a limit long enough for Codex to refresh its catalog, for the next sync to use.
 * Call it without the sync lock, after `syncPlugins` returned `needsListing`.
 */
export async function inspectSlowPlugins(options) {
  const { available } = await inspectAndRemember({ now: Date.now(), ...options, timeoutMs: SLOW_INSPECTION_TIMEOUT_MS });
  // Without a listing to trust, the next sync asks the agent itself and reports what is wrong.
  if (!available) await rm(await inventoryPath(options.vaultPath, options.agent), { force: true });
}

/** Uses the listing an idle sync would trust, and runs the agent CLI only when there is none. */
export async function currentPlugins({ vaultPath, agent = 'codex' }) {
  const now = Date.now();
  const remembered = await readInventory({ vaultPath, agent, commandAvailable: commandExists, now });
  return remembered?.inspection ?? inspectAndRemember({ vaultPath, agent, now, forStatus: true });
}

export async function inspectPlugins({
  agent = 'codex',
  commandAvailable = commandExists,
  runCommand = run,
  claudeConfigDir,
  timeoutMs = INSPECTION_TIMEOUT_MS,
} = {}) {
  const { label, command, list } = pluginProvider(agent);
  if (!await commandAvailable(command)) {
    return { available: false, installed: [], error: `${label} CLI is not installed` };
  }
  try {
    return { available: true, ...await list(runCommand, { claudeConfigDir, timeoutMs }), error: null };
  } catch (error) {
    if (error.message.includes('timed out')) return timedOutInspection(agent);
    return { available: false, installed: [], error: `Could not inspect ${label} plugins on this device` };
  }
}

function timedOutInspection(agent) {
  return {
    available: false,
    installed: [],
    error: `${pluginProvider(agent).label} plugin inspection timed out`,
    timedOut: true,
  };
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

// Inspection uses null for device-only sources and omits marketplaces it did not list.
function matchesMarketplaceSource(configured, expected) {
  if (expected === null) return false;
  if (!configured) return configured === expected;
  return expected === undefined || canonicalSource(configured) === canonicalSource(expected);
}

// The profile's plugins that this device runs under the same name from somewhere else.
function pluginsFromOtherSources(profile, { installed = [], marketplaces = {} } = {}) {
  const wanted = new Set(profile?.plugins);
  const configured = new Map(Object.entries(marketplaces));
  const expected = new Map(Object.entries(profile?.marketplaces ?? {}));
  return installed.filter(({ selector, marketplace, enabled }) => enabled && wanted.has(selector)
    && expected.get(marketplace) !== null
    && !matchesMarketplaceSource(configured.get(marketplace), expected.get(marketplace)))
    .map(({ selector, marketplace }) => ({
      selector, source: configured.get(marketplace), expected: expected.get(marketplace),
    }));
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
  const local = await readLocalPluginState(localPath, agent);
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
    const release = await acquireDirectoryLease(root, { label: `${provider.label} plugin update`, wait: false })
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
    readLocalPluginState(localPath, agent),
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

async function readLocalPluginState(filePath, agent) {
  const state = await readJson(filePath, null).catch(() => null);
  const current = state?.version === pluginProvider(agent).cacheVersion;
  return {
    failed: current && isPlainObject(state.failed) ? state.failed : {},
    warnings: current && Array.isArray(state.warnings) ? state.warnings : [],
    timed_out_at: typeof state?.timed_out_at === 'string' ? state.timed_out_at : null,
    // Keep reading failures recorded by clients that shared this file with the updater.
    update_failure: typeof state?.update_failure === 'string' ? state.update_failure : null,
  };
}

export function pluginProfileStatus(profile, inspection) {
  const installed = inspection?.installed;
  const desired = profile?.plugins || [];
  const elsewhere = new Set(pluginsFromOtherSources(profile, inspection).map(({ selector }) => selector));
  const bySelector = new Map((installed ?? []).filter(({ selector, marketplace }) => !elsewhere.has(selector)
    && profile?.marketplaces?.[marketplace] !== null)
    .map((plugin) => [plugin.selector, plugin]));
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
    ...pluginProfileStatus(profile, inspection),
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

// Failures recorded for the profile as it is now. A changed profile is a new request.
function currentFailures(profile, failed) {
  const profileHash = profile ? pluginProfileHash(profile) : null;
  return new Map(Object.entries(failed)
    .filter(([selector, failure]) => failure?.profile_hash === profileHash && profile?.plugins.includes(selector)));
}

function installable(profile, inspection, failures, retryFailed) {
  const installed = new Set(inspection.installed.map((plugin) => plugin.selector));
  const failed = currentFailures(profile, failures);
  return profile.plugins.filter((selector) => !installed.has(selector)
    && profile.marketplaces?.[selectorMarketplace(selector)] !== null && (retryFailed || !failed.has(selector)));
}

/**
 * Installs the plugins missing from this device's assigned profile, then publishes the device's
 * report. Never uninstalls. Returns null without running the agent CLI when the device is unassigned.
 * An install that failed for the current profile is only retried when `retryFailed` is set, so the
 * daemon does not repeat it every cycle while a manual sync still can. An inspection that timed out
 * is likewise skipped for an hour, since each attempt holds the apply lock until it gives up.
 * With `reuseInventory`, an earlier listing stands in for up to a day while the agent's plugin files
 * are unchanged, because listing costs far more than the rest of an idle sync.
 * Updates are not run here: pass the returned `updateTargets` to `updatePlugins` once the apply
 * lock is released.
 */
export async function syncPlugins({
  vaultPath,
  deviceId,
  agent = 'codex',
  retryFailed = false,
  reuseInventory = false,
  allowExpired = false,
  commandAvailable = commandExists,
  runCommand = run,
  claudeConfigDir,
  now = Date.now(),
} = {}) {
  const provider = pluginProvider(agent);
  const warnings = [];
  // Older clients reject a vault holding invalid JSON, so an unreadable report of our own is
  // replaced with a valid one: a fresh report, or the unavailable status when there is none.
  let ownReportUnreadable = false;
  let previousState = await loadPluginState(vaultPath, deviceId, agent).catch(() => {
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

  const localPath = await localPluginStatePath(vaultPath, agent);
  const local = await readLocalPluginState(localPath, agent);
  const sinceTimeout = now - Date.parse(local.timed_out_at);
  const remembered = reuseInventory
    ? await readInventory({ vaultPath, agent, commandAvailable, claudeConfigDir, now, allowExpired })
    : null;
  const skipInspection = !retryFailed && sinceTimeout >= 0 && sinceTimeout < TIMEOUT_RETRY_MS;
  const inspect = () => (skipInspection
    ? timedOutInspection(agent)
    : inspectAndRemember({ vaultPath, agent, commandAvailable, runCommand, claudeConfigDir, now }));
  let inspection = remembered?.inspection ?? await inspect();
  if (profile) {
    const storedProfile = profile;
    const [assignments, states, removed] = await Promise.all([
      profile.auto_adopt ? listPluginAssignments(vaultPath, agent) : [],
      profile.auto_adopt ? listPluginStates(vaultPath, agent, warnings) : [],
      loadRemovedPlugins(vaultPath, profile.name, agent),
    ]);
    const withInventory = () => effectivePluginProfile(storedProfile, {
      assignments,
      states,
      deviceId,
      installed: inspection.available ? inspection.installed : null,
      marketplaces: inspection.marketplaces,
      removed,
      warnings,
    });
    profile = withInventory();
    // Look again before installing what an older listing did not have.
    if (remembered?.age >= RECENT_INVENTORY_MS && installable(profile, inspection, local.failed, retryFailed).length) {
      inspection = await inspect();
      profile = withInventory();
    }
  }
  warnings.push(...inspection.warnings || []);
  const profileHash = profile ? pluginProfileHash(profile) : null;
  const failed = currentFailures(profile, local.failed);
  const installErrors = [];
  if (profile && inspection.available) {
    const missing = installable(profile, inspection, local.failed, retryFailed);
    if (missing.length) {
      const failures = await provider.installMissing({ missing, profile, inspection, runCommand });
      for (const selector of missing) failed.delete(selector);
      for (const [selector, reason] of failures) {
        failed.set(selector, { profile_hash: profileHash, reason });
        installErrors.push(`Could not install ${selector}; ${reason}`);
      }
      inspection = await inspectAndRemember({ vaultPath, agent, commandAvailable, runCommand, claudeConfigDir, now });
    }
  }
  for (const plugin of inspection.installed) failed.delete(plugin.selector);
  for (const { selector, source, expected } of pluginsFromOtherSources(profile, inspection)) {
    warnings.push(source === undefined
      ? `${selector} on this device is missing the expected marketplace source ${expected}`
      : `${selector} on this device comes from ${source || 'a local or private source'}, not ${expected || 'a source its profile knows'}`);
  }
  if (ownReportUnreadable) warnings.push(rewrote);
  if (!inspection.available && previousState && agent === 'claude') {
    previousState = Object.values(profile?.marketplaces ?? {}).includes(null)
      ? null
      : parsePluginReport(previousState, deviceId, agent, warnings);
  }

  const inspectionErrors = inspection.error ? [inspection.error] : [];
  // A manual sync gives up sooner than the slow listing that only the daemon runs, so it must not delay that one.
  const timedOutAt = skipInspection || retryFailed ? local.timed_out_at : new Date(now).toISOString();
  const nextLocal = {
    ...local,
    failed: Object.fromEntries(failed),
    warnings: [...new Set([...inspectionErrors, ...warnings])],
    timed_out_at: inspection.timedOut ? timedOutAt : null,
  };
  // Lets the daemon log a problem once instead of every cycle.
  const errorsChanged = !isDeepStrictEqual({ ...nextLocal, timed_out_at: null }, { ...local, timed_out_at: null });
  if (!isDeepStrictEqual(nextLocal, local)) await writePrivateJson(localPath, { version: provider.cacheVersion, ...nextLocal });
  const { available } = inspection;
  const report = pluginReport({ agent, deviceId, assignment, profile, inspection: available ? inspection : undefined });
  // Without a live inspection, only replace an unreadable report.
  if (available || ownReportUnreadable) await publishPluginReport(vaultPath, report, { repairOnly: !available });
  return {
    ...(available ? report : previousState || report),
    available,
    errors: [...new Set([...inspectionErrors, ...installErrors, ...warnings])],
    failed: nextLocal.failed,
    needsListing: inspection === remembered?.inspection
      ? remembered.age >= INVENTORY_REUSE_MS
      : Boolean(inspection.timedOut) && !skipInspection,
    errorsChanged,
    ...(available && provider.update && profile && {
      updateTargets: claudePluginUpdateTargets(profile, inspection),
    }),
  };
}
