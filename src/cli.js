#!/usr/bin/env node
import { constants } from 'node:fs';
import { access, lstat, mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import path from 'node:path';

import { loadConfig, saveConfig, defaultRepoPath } from './core/config.js';
import {
  addTarget,
  defaultDeviceId,
  inspectTargets,
  isManagedSkillPath,
  installSkill,
  installSkills,
  initializeLocalPathState,
  listDevices,
  loadLocalDevice,
  managedProjections,
  migrateLegacyLocalPathState,
  planLinks,
  removeTargetAndPrune,
  rollbackLinks,
  setDeviceAutoImport,
  setGlobalInstructionsProfile,
  setSkillTargets,
  setTargetAutoImport,
  uninstallSkillAndPrune,
  uninstallSkills,
  validateRequestedTargets,
} from './core/device.js';
import { checkVault, checkVaultForPush } from './core/check.js';
import { isGlobalInstallTarget } from './core/device-assignments.js';
import {
  matrixAssignmentChanges,
  renderSkillSelectionChanges,
  renderSkillDeviceMatrix,
  setDraftSkillAssignmentTargets,
  skillAssignmentTargets,
  skillDeviceMarker,
  skillDeviceState,
  skillSelectionChanges,
} from './core/matrix.js';
import {
  assertSafePathSegment,
  ensureDir,
  exists,
  expandHome,
  readJson,
  readSkillName,
  removePath,
} from './core/fs.js';
import { cloneRepo, commandExists, commitAllIfChanged, gh, git, isGitRepo, push, run } from './core/git.js';
import { generateGroups, loadGroupsConfig } from './core/groups.js';
import {
  DEFAULT_CLAUDE_INSTRUCTIONS_PATH,
  DEFAULT_CURSOR_RULE_PATH,
  DEFAULT_GLOBAL_INSTRUCTIONS_PATH,
  addGlobalInstructionsPath,
  assignGlobalInstructionsProfile,
  deviceHasClaude,
  discoverGlobalInstructions,
  disableGlobalInstructions,
  enableGlobalInstructions,
  forkGlobalInstructionsProfile,
  globalInstructionProviderPaths,
  importGlobalInstructionsProfile,
  inspectGlobalInstructions,
  isCursorRulePath,
  listGlobalInstructionProfiles,
  removeGlobalInstructionsPath,
  selectGlobalInstructionsProfile,
  unlinkableGlobalInstructionsPaths,
} from './core/instructions.js';
import {
  addSkillToVault,
  buildRegistry,
  compareSkillToVault,
  deleteSkillFromVault,
  ensureSkillInRegistry,
  ensureVault,
  loadRegistry,
  loadVaultConfig,
  rebuildRegistry,
  refreshChangedRegistryEntries,
  setVaultPolicy,
  validateSkillFolder,
} from './core/registry.js';
import {
  assignPluginProfile,
  effectivePluginProfile,
  importablePluginSelectors,
  inspectPlugins,
  listPluginAssignments,
  listPluginProfiles,
  listPluginStates,
  loadLocalPluginState,
  loadPluginProfile,
  loadRemovedPlugins,
  normalizePluginSelector,
  pluginProfileHash,
  pluginProvider,
  removePluginFromProfile,
  saveRemovedPlugins,
  savePluginProfile,
  setPluginProfileAutoAdopt,
} from './core/plugins.js';
import { cloneSkillSource, discoverSkillFolders, importSourceForAgent, isRemoteSkillSource, selectDiscoveredSkills, supportedImportSources } from './core/source.js';
import { bootstrapLaunchAgent, daemonInvocation, renderLaunchAgent, renderSystemdUserService } from './core/service.js';
import { syncVault } from './core/sync.js';

const args = process.argv.slice(2);

// Every command declares its operands and options here. runCommand() validates argv
// against this table before a command can load, sync, or push the vault.
const skillNameArg = segment('Skill name');
const deviceIdArg = segment('Device ID');
const targetNameArg = segment('Target name');
const targetList = listArgument('target', targetNameArg);
const packNameArg = segment('Pack name');
const pluginProfileArg = segment('Plugin profile');
const instructionProfileArg = segment('Instruction profile');
const onOff = oneOf('on', 'off', 'true', 'false');
const deviceOptions = { '--device': deviceIdArg, '-d': deviceIdArg };
const targetOptions = { '--target': targetList, '-t': targetList, '--global': true, '-g': true };
const conflictOptions = { '--conflict': oneOf('skip', 'use-vault', 'overwrite-vault', 'rename'), '--as': skillNameArg };
const instructionsSpec = {
  run: instructionsCommand,
  usage: 'skillsync instructions <status|profiles|import|use|use-device|fork|link|unlink|enable|disable>',
  default: 'status',
  subcommands: {
    status: {},
    profiles: {},
    import: {
      usage: 'skillsync instructions import [--name profile] [--from path] [--to path] [--separate]',
      options: { '--name': instructionProfileArg, '--from': text, '--path': text, '--to': listArgument('path'), '--separate': true },
    },
    use: {
      usage: 'skillsync instructions use <profile> [--device id] [--path path]',
      operands: [instructionProfileArg],
      options: { '--device': deviceIdArg, '--path': text },
    },
    'use-device': {
      usage: 'skillsync instructions use-device <source-device> [--device target-device] [--path path]',
      operands: [deviceIdArg],
      options: { '--device': deviceIdArg, '--path': text },
    },
    fork: {
      usage: 'skillsync instructions fork [profile]',
      optional: [instructionProfileArg],
      options: { '--name': instructionProfileArg },
      operandOption: '--name',
    },
    link: { usage: 'skillsync instructions link <path>', operands: [pathArgument] },
    unlink: { usage: 'skillsync instructions unlink <path>', operands: [pathArgument] },
    enable: {
      usage: 'skillsync instructions enable [--profile profile] [--path path] [--from-local|--use-vault]',
      options: { '--profile': instructionProfileArg, '--path': text, '--from-local': true, '--use-vault': true },
      exclusive: ['--from-local', '--use-vault'],
    },
    disable: { usage: 'skillsync instructions disable [--device id]', options: { '--device': deviceIdArg } },
  },
};
const agentOptions = { '--agent': oneOf('codex', 'claude') };
const pluginsSpec = {
  run: pluginsCommand,
  usage: 'skillsync plugins status|profiles|show <profile>|import --name <profile>|use <profile> [--device id]|auto-adopt <profile> <on|off>|remove <plugin@marketplace> [--agent codex|claude]',
  default: 'status',
  subcommands: {
    status: { usage: 'skillsync plugins status [--agent codex|claude]', options: agentOptions },
    profiles: { usage: 'skillsync plugins profiles [--agent codex|claude]', options: agentOptions },
    show: { usage: 'skillsync plugins show <profile> [--agent codex|claude]', operands: [pluginProfileArg], options: agentOptions },
    import: {
      usage: 'skillsync plugins import --name <profile> [--plugin plugin@marketplace] [--auto-adopt|--no-auto-adopt] [--agent codex|claude]',
      optional: [pluginProfileArg],
      options: {
        '--name': pluginProfileArg,
        '--plugin': listArgument('plugin'),
        '--plugins': listArgument('plugin'),
        '--auto-adopt': true,
        '--no-auto-adopt': true,
        ...agentOptions,
      },
      exclusive: ['--auto-adopt', '--no-auto-adopt'],
      operandOption: '--name',
    },
    use: {
      usage: 'skillsync plugins use <profile> [--device id] [--agent codex|claude]',
      operands: [pluginProfileArg],
      options: { ...deviceOptions, ...agentOptions },
    },
    'auto-adopt': {
      usage: 'skillsync plugins auto-adopt <profile> <on|off> [--agent codex|claude]',
      operands: [pluginProfileArg, onOff],
      options: agentOptions,
    },
    remove: {
      usage: 'skillsync plugins remove <plugin@marketplace> [--agent codex|claude]',
      operands: [pluginSelectorArg],
      options: agentOptions,
    },
  },
};
const deviceSpec = {
  run: deviceCommand,
  usage: 'skillsync device list | skillsync device show <device-id>',
  default: 'list',
  subcommands: { list: {}, show: { usage: 'skillsync device show <device-id>', operands: [deviceIdArg] } },
};
const packSpec = {
  run: packCommand,
  usage: 'skillsync pack list|show <pack>|install <pack> [--target targets] [--global]',
  default: 'list',
  subcommands: {
    list: {},
    show: { usage: 'skillsync pack show <pack>', operands: [packNameArg] },
    install: { usage: 'skillsync pack install <pack> [--target targets] [--global]', operands: [packNameArg], options: targetOptions },
  },
};
const targetAutoAdopt = { usage: 'skillsync target auto-adopt <name> <on|off>', operands: [targetNameArg, oneOf('on', 'off')] };
const commands = {
  ui: { run: runUi },
  setup: {
    run: setup,
    usage: 'skillsync setup [--name skills] [--repo owner/repo|url] [--path path] [--yes]',
    options: { '--name': text, '--repo': text, '--path': text, '--yes': true, '-y': true },
  },
  connect: { run: connect, usage: 'skillsync connect <owner/repo|url> [--path path]', operands: [pathArgument], options: { '--path': text } },
  status: { run: status },
  list: { run: listSkills },
  installed: { run: installedCommand, usage: 'skillsync installed [--device id]', options: deviceOptions },
  matrix: { run: matrixCommand, usage: 'skillsync matrix [--edit]', options: { '--edit': true } },
  instructions: instructionsSpec,
  agents: instructionsSpec,
  plugin: pluginsSpec,
  plugins: pluginsSpec,
  device: deviceSpec,
  devices: deviceSpec,
  groups: { run: groupsCommand, usage: 'skillsync groups [--summary]', options: { '--summary': true } },
  pack: packSpec,
  packs: packSpec,
  add: {
    run: addSkill,
    usage: 'skillsync add <skill-folder-or-git-url> [--name name] [--skill name] [--list] [--target targets] [--global] [--no-install] [--conflict skip|use-vault|overwrite-vault|rename]',
    operands: [pathArgument],
    options: {
      ...targetOptions,
      ...conflictOptions,
      '--name': skillNameArg,
      '--skill': listArgument('skill'),
      '-s': listArgument('skill'),
      '--list': true,
      '-l': true,
      '--full-depth': true,
      '--all-targets': true,
      '--no-install': true,
      '--yes': true,
      '-y': true,
    },
  },
  import: {
    run: importSkills,
    usage: 'skillsync import <hermes|codex|opencode> [--conflict skip|use-vault|overwrite-vault|rename]',
    operands: [text],
    options: { ...conflictOptions, '--name': skillNameArg },
  },
  install: {
    run: install,
    usage: 'skillsync install <skill> [--device id] [--target targets] [--global]',
    operands: [skillNameArg],
    options: { ...deviceOptions, ...targetOptions },
  },
  uninstall: {
    run: uninstall,
    usage: 'skillsync uninstall <skill> [--device id] [--target targets] [--global]',
    operands: [skillNameArg],
    options: { ...deviceOptions, ...targetOptions },
  },
  delete: { run: deleteSkill, usage: 'skillsync delete <skill> [--yes]', operands: [skillNameArg], options: { '--yes': true, '-y': true } },
  target: {
    run: target,
    usage: 'skillsync target add|remove|auto-adopt ...',
    subcommands: {
      add: {
        usage: 'skillsync target add <name> <path> [--mode symlink|copy] [--scan-path path] [--no-auto-adopt]',
        operands: [targetNameArg, pathArgument],
        options: { '--mode': oneOf('symlink', 'copy'), '--scan-path': text, '--no-auto-adopt': true, '--no-auto-import': true },
      },
      remove: { usage: 'skillsync target remove <name>', operands: [targetNameArg] },
      'auto-adopt': targetAutoAdopt,
      'auto-import': targetAutoAdopt,
    },
  },
  'auto-adopt': { run: autoAdoptCommand, usage: 'skillsync auto-adopt [show|on|off]', optional: [oneOf('show', 'on', 'off', 'true', 'false')] },
  policy: {
    run: policyCommand,
    usage: 'skillsync policy show | skillsync policy set delete-unassigned-skills <on|off>',
    default: 'show',
    subcommands: {
      show: {},
      set: { usage: 'skillsync policy set delete-unassigned-skills <on|off>', operands: [oneOf('delete-unassigned-skills'), onOff] },
    },
  },
  sync: {
    run: syncCommand,
    usage: 'skillsync sync [--dry-run] [--no-pull] [--discard-local-changes]',
    options: { '--dry-run': true, '--no-pull': true, '--discard-local-changes': true },
  },
  scan: { run: scanCommand, usage: 'skillsync scan [--json]', options: { '--json': true } },
  check: { run: checkCommand },
  rollback: { run: rollbackCommand },
  doctor: { run: doctor },
  service: { run: service, usage: 'skillsync service install', subcommands: { install: {} } },
  daemon: { run: daemon, usage: 'skillsync daemon [--interval seconds]', options: { '--interval': text } },
  help: { run: help },
  '--help': { run: help },
  '-h': { run: help },
};

runCommand(args).catch((error) => {
  console.error(`\nskillsync: ${error.message}`);
  if (process.env.SKILLSYNC_DEBUG) console.error(error.stack);
  process.exit(1);
});

// The CLI and the TUI both enter commands here, so every invocation is validated.
async function runCommand([command = 'ui', ...rest]) {
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command: ${command}. Run: skillsync help`);
  const spec = commands[command];
  if (spec.run === help || rest.includes('--help') || rest.includes('-h')) return help();
  return spec.run(parseArguments(spec, rest, `skillsync ${command}`));
}

// Returns one entry per declared operand (undefined when an optional one is
// absent), then the options, so commands can read operands by position.
function parseArguments(spec, rest, name) {
  const usage = `Usage: ${spec.usage ?? name}`;
  if (spec.subcommands) {
    // Options alone, as in `plugins --agent claude`, apply to the default subcommand.
    const [subcommand, ...tail] = spec.default && (!rest.length || rest[0].startsWith('-'))
      ? [spec.default, ...rest]
      : rest;
    if (!Object.hasOwn(spec.subcommands, subcommand)) throw new Error(usage);
    return [subcommand, ...parseArguments(spec.subcommands[subcommand], tail, `${name} ${subcommand}`)];
  }
  const { operands = [], optional = [], options = {}, exclusive = [], operandOption } = spec;
  const slots = [...operands, ...optional];
  const positionals = [];
  const flags = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    const option = Object.hasOwn(options, token) ? options[token] : undefined;
    if (option === true) {
      flags.push(token);
      continue;
    }
    if (option) {
      const value = rest[index += 1];
      if (!value?.trim() || value.startsWith('-')) throw new Error(`Missing value for ${token}. ${usage}`);
      flags.push(token, option(value, usage, token));
      continue;
    }
    const slot = slots[positionals.length];
    // Path operands may start with a single dash, such as -skills.
    if (token.startsWith(slot === pathArgument ? '--' : '-')) throw new Error(`Unknown option ${token}. ${usage}`);
    if (!slot) throw new Error(`Unexpected argument ${token}. ${usage}`);
    positionals.push(slot(token, usage));
  }
  if (positionals.length < operands.length) throw new Error(usage);
  if (exclusive.length && exclusive.every((flag) => flags.includes(flag))) {
    throw new Error(`Choose only one: ${exclusive.join(' or ')}`);
  }
  if (operandOption && positionals.length && flags.includes(operandOption)) {
    throw new Error(`Give either an argument or ${operandOption}, not both. ${usage}`);
  }
  return [...slots.map((_, index) => positionals[index]), ...flags];
}

function segment(label) {
  return (value) => assertSafePathSegment(value, label);
}

function pluginSelectorArg(value, usage) {
  try {
    return normalizePluginSelector(value);
  } catch (error) {
    throw new Error(`${error.message}. ${usage}`);
  }
}

function oneOf(...values) {
  return (value, usage) => {
    if (values.includes(value)) return value;
    throw new Error(`Expected ${values.join(', ')}; received ${value}. ${usage}`);
  };
}

function commaSeparatedValues(value) {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function listArgument(label, validate) {
  return (value, usage, flag) => {
    const items = commaSeparatedValues(value);
    if (!items.length) throw new Error(`Expected at least one ${label} for ${flag}. ${usage}`);
    if (validate) for (const item of items) validate(item);
    return value;
  };
}

function text(value, usage) {
  if (!value.trim()) throw new Error(usage);
  return value;
}

function pathArgument(value, usage) {
  return text(value, usage);
}

function flagValue(rest, flag, fallback = undefined) {
  const index = rest.indexOf(flag);
  if (index === -1) return fallback;
  const value = rest[index + 1];
  if (!value?.trim() || value.startsWith('-')) throw new Error(`Missing value for ${flag}`);
  return value;
}

function flagList(rest, flags) {
  const values = [];
  for (const [index, token] of rest.entries()) {
    if (!flags.includes(token)) continue;
    values.push(...commaSeparatedValues(rest[index + 1]));
  }
  return [...new Set(values)];
}

function hasFlag(rest, flag) {
  return rest.includes(flag);
}

async function promptWithEscape(promptPromise, escapeValue = null) {
  if (!process.stdin.isTTY) return promptPromise;
  const onKeypress = (_value, key) => {
    if (key?.name === 'escape' && typeof promptPromise.cancel === 'function') {
      promptPromise.cancel();
    }
  };
  process.stdin.on('keypress', onKeypress);
  try {
    return await promptPromise;
  } catch (error) {
    if (error?.name === 'CancelPromptError') return escapeValue;
    throw error;
  } finally {
    process.stdin.off('keypress', onKeypress);
  }
}

function promptPageSize(itemCount, { min = 8, max = 28, reservedRows = 6 } = {}) {
  const rows = Number(process.stdout.rows) || 30;
  const availableRows = Math.max(min, rows - reservedRows);
  return Math.max(1, Math.min(itemCount, max, availableRows));
}

async function configured({ initialize = true, config } = {}) {
  config ??= await loadConfig();
  if (!config.repoPath || !await exists(config.repoPath)) {
    throw new Error('SkillSync is not set up. Run: skillsync setup');
  }
  if (!await isGitRepo(config.repoPath)) {
    throw new Error(`SkillSync vault checkout is missing Git metadata: ${config.repoPath}`);
  }
  if (initialize) {
    await ensureVault(config.repoPath);
    await migrateLegacyLocalPathState({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
    });
  }
  return config;
}

async function resolveRepoCloneUrl(repo) {
  const githubRepo = githubRepoName(repo);
  if (githubRepo) return verifiedRepoCloneUrl(githubRepo);
  throw new Error('SkillSync vaults must be private GitHub repositories. Use owner/repo or a github.com clone URL.');
}

function githubRepoName(repo) {
  const shorthand = String(repo).match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (shorthand) return shorthand[1];

  const scp = String(repo).match(/^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  if (scp) return scp[1];

  try {
    const url = new URL(repo);
    if (url.hostname.toLowerCase() !== 'github.com') return null;
    const match = url.pathname.match(/^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
    return match?.[1] || null;
  } catch {
    return null;
  }
}

async function verifiedRepoCloneUrl(repo) {
  const { stdout } = await gh(['repo', 'view', repo, '--json', 'isPrivate,url', '--jq', '.']);
  const view = JSON.parse(stdout);
  if (!view.isPrivate) throw new Error(`${repo} exists but is not private. Make it private before using it as a skill vault.`);
  return view.url;
}

async function ensureOwnedVaultRepo(owner, name) {
  const repo = `${owner}/${name}`;
  let repoExists = true;
  try {
    await gh(['repo', 'view', repo]);
  } catch {
    repoExists = false;
  }
  if (!repoExists) {
    console.log(`Creating private GitHub repo ${repo}...`);
    await gh(['repo', 'create', repo, '--private', '--description', 'Private AI agent skills vault'], undefined, { inherit: true });
  }
  return verifiedRepoCloneUrl(repo);
}

async function ensureVaultCheckout(repo, repoPath) {
  if (!await isGitRepo(repoPath)) {
    console.log(`Cloning ${repo} to ${repoPath}...`);
    await cloneRepo(repo, repoPath);
    return;
  }
  const { stdout } = await git(['remote', 'get-url', 'origin'], repoPath);
  const expected = githubRepoName(repo);
  const actual = githubRepoName(stdout.trim());
  if (!expected || !actual || expected.toLowerCase() !== actual.toLowerCase()) {
    throw new Error(`Existing checkout at ${repoPath} is not the selected vault repository ${expected || repo}`);
  }
}

async function identityForCheckout(repoPath) {
  const config = await loadConfig();
  const configuredPath = path.resolve(config.repoPath);
  const [configuredLocation, selectedLocation] = await Promise.all(
    [configuredPath, repoPath].map((directory) => realpath(directory).catch((error) => {
      if (error.code === 'ENOENT') return directory;
      throw error;
    })),
  );
  // Copy ownership markers include the saved vault path.
  return configuredLocation === selectedLocation
    ? { repoPath: configuredPath, deviceId: config.deviceId }
    : { repoPath, deviceId: defaultDeviceId() };
}

async function requireGitHubTools() {
  if (!await commandExists('git')) throw new Error('git is required');
  if (!await commandExists('gh')) throw new Error('gh CLI is required. Install GitHub CLI, run gh auth login, then retry.');
  await gh(['auth', 'status']).catch(() => {
    throw new Error('gh is not authenticated. Run: gh auth login');
  });
}

async function setup(rest) {
  const yes = hasFlag(rest, '--yes') || hasFlag(rest, '-y');
  await requireGitHubTools();

  const repoArg = flagValue(rest, '--repo');
  const selectedPath = path.resolve(expandHome(flagValue(rest, '--path', defaultRepoPath())));
  const { repoPath, deviceId } = await identityForCheckout(selectedPath);
  let repo = repoArg;
  if (!repo) {
    const { stdout: ownerOut } = await gh(['api', 'user', '--jq', '.login']);
    const owner = ownerOut.trim();
    const nameArg = flagValue(rest, '--name');
    if (nameArg || yes || !process.stdin.isTTY) {
      repo = await ensureOwnedVaultRepo(owner, nameArg || 'skills');
    } else {
      const { input, select } = await import('@inquirer/prompts');
      const setupMode = await promptWithEscape(select({
        message: 'Which skills vault do you want to use?',
        loop: false,
        pageSize: 2,
        choices: [
          { name: 'Use an existing GitHub repo', value: 'existing' },
          { name: `Create or use ${owner}/<name>`, value: 'owned' },
        ],
      }));
      if (!setupMode) return;
      if (setupMode === 'existing') {
        const existingRepo = await input({ message: 'Existing vault repo (owner/repo or URL):', default: `${owner}/skills` });
        repo = await resolveRepoCloneUrl(existingRepo);
      } else {
        const name = await input({ message: `Vault repo name under ${owner}:`, default: 'skills' });
        repo = await ensureOwnedVaultRepo(owner, name);
      }
    }
  } else {
    repo = await resolveRepoCloneUrl(repo);
  }

  await mkdir(path.dirname(repoPath), { recursive: true });
  await ensureVaultCheckout(repo, repoPath);

  await ensureVault(repoPath);
  await initializeLocalPathState({ vaultPath: repoPath, deviceId });
  await saveConfig({ version: 1, repo, repoPath, deviceId });
  await maybeAddDetectedTargets(repoPath, deviceId, yes);
  await rebuildRegistry(repoPath);
  await commitInitialVault(repoPath);
  await syncVault({ vaultPath: repoPath, deviceId, pull: false });

  console.log('\nSkillSync setup complete.');
  console.log(`Vault: ${repoPath}`);
  console.log('Run `skillsync` to open the UI.');
}

async function connect(rest) {
  await requireGitHubTools();
  const repoArg = rest[0];
  const repo = await resolveRepoCloneUrl(repoArg);
  const selectedPath = path.resolve(expandHome(flagValue(rest, '--path', defaultRepoPath())));
  const { repoPath, deviceId } = await identityForCheckout(selectedPath);
  await mkdir(path.dirname(repoPath), { recursive: true });
  await ensureVaultCheckout(repo, repoPath);
  await ensureVault(repoPath);
  await initializeLocalPathState({ vaultPath: repoPath, deviceId });
  await saveConfig({ version: 1, repo, repoPath, deviceId });
  await rebuildRegistry(repoPath);
  console.log(`Connected ${repoPath} to ${repo}`);
}

async function maybeAddDetectedTargets(repoPath, deviceId, yes) {
  const device = await loadLocalDevice(repoPath, deviceId);
  const candidates = [
    { name: 'hermes', path: '~/.hermes/skills/personal', scanPath: '~/.hermes/skills' },
    { name: 'claude', path: '~/.claude/skills' },
    { name: 'codex', path: '~/.codex/skills' },
    { name: 'opencode', path: importSourceForAgent('opencode').root },
    { name: 'grok', path: '~/agent-data/workflows' },
  ];
  const detected = [];
  for (const candidate of candidates) {
    if (Object.hasOwn(device.targets, candidate.name)) continue;
    const expanded = expandHome(candidate.path);
    const scanExpanded = expandHome(candidate.scanPath || candidate.path);
    const parentExists = await exists(path.dirname(expanded));
    const dirExists = await exists(expanded);
    const scanExists = await exists(scanExpanded);
    if (dirExists || parentExists || scanExists) detected.push(candidate);
  }
  if (!detected.length) return;
  let selected = detected;
  if (!yes && process.stdin.isTTY) {
    const { checkbox } = await import('@inquirer/prompts');
    selected = await checkbox({
      message: 'Which local skill targets should SkillSync manage?',
      choices: detected.map((target) => ({ name: `${target.name} (${target.path})`, value: target })),
    });
  }
  for (const targetConfig of selected) {
    await addTarget({
      vaultPath: repoPath,
      deviceId,
      name: targetConfig.name,
      targetPath: targetConfig.path,
      scanPath: targetConfig.scanPath,
      mode: 'symlink',
    });
  }
}

async function commitInitialVault(repoPath) {
  if (!await isGitRepo(repoPath)) return;
  await checkVault(repoPath);
  await commitAllIfChanged(repoPath, 'chore: initialize skills vault');
  const hasUpstream = await git(['rev-parse', '--verify', '--quiet', '@{u}'], repoPath)
    .then(() => true)
    .catch(() => false);
  // Let syncVault reconcile remote changes before pushing an established vault.
  if (hasUpstream) return;
  await checkVaultForPush(repoPath);
  try {
    await git(['push', '--set-upstream'], repoPath);
  } catch {
    await checkVaultForPush(repoPath);
    await git(['push', '-u', 'origin', 'HEAD:main'], repoPath);
  }
}

async function status() {
  const config = await configured();
  await refreshChangedRegistryEntries(config.repoPath);
  const registry = await loadRegistry(config.repoPath);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const detectedCount = countDetectedSkills(device);
  console.log(`Vault: ${config.repoPath}`);
  console.log(`Device: ${device.display_name} (${device.device_id})`);
  console.log(`Available skills: ${Object.keys(registry.skills).length}`);
  console.log(`Installed here: ${detectedCount} local detected, ${countManagedSkills(device)} SkillSync-managed`);
  console.log(`Targets: ${Object.keys(device.targets).join(', ') || 'none'}`);
}

function countDetectedSkills(device) {
  return Object.values(device.detected || {}).reduce((count, skills) => count + (Array.isArray(skills) ? skills.length : 0), 0);
}

function countManagedSkills(device) {
  return new Set([
    ...Object.keys(device.installed || {}),
    ...(Array.isArray(device.global_installed) ? device.global_installed : []),
  ]).size;
}

async function listSkills() {
  const config = await configured();
  await refreshChangedRegistryEntries(config.repoPath);
  const registry = await loadRegistry(config.repoPath);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const names = Object.keys(registry.skills).sort();
  if (!names.length) {
    console.log('No skills in vault yet. Add one with: skillsync add <skill-folder>');
    return;
  }
  const localByName = new Map((await localSkillEntries(device, registry, config.repoPath)).map((skill) => [skill.name, skill]));
  for (const name of names) {
    const localSkill = localByName.get(name);
    const targetSummary = localSkill ? localSkillTargetSummary(localSkill) : '';
    const state = localSkill?.globalInstalled || localSkill?.managedTargets.length ? 'managed' : 'local';
    console.log(`${targetSummary ? '✓' : '○'} ${name}${targetSummary ? `  [${state}: ${targetSummary}]` : ''}`);
  }
}

async function localSkillEntries(device, registry, vaultPath) {
  const byName = new Map();
  const entryFor = (name) => {
    if (!byName.has(name)) {
      byName.set(name, {
        name,
        managedTargets: new Set(),
        globalInstalled: false,
        detectedTargets: [],
        inVault: Object.hasOwn(registry.skills, name),
      });
    }
    return byName.get(name);
  };

  for (const [name, targets] of Object.entries(device.installed || {})) {
    const entry = entryFor(name);
    for (const target of Array.isArray(targets) ? targets : []) entry.managedTargets.add(target);
  }

  for (const name of Array.isArray(device.global_installed) ? device.global_installed : []) {
    entryFor(name).globalInstalled = true;
  }

  for (const [targetName, skills] of Object.entries(device.detected || {})) {
    if (!Array.isArray(skills)) continue;
    for (const skill of skills) {
      // Vendor skills belong to their plugin or Claude account sync; never offer to manage or remove them.
      if (skill.vendor) continue;
      const entry = entryFor(skill.name);
      entry.inVault ||= Boolean(skill.in_vault);
      entry.detectedTargets.push({
        targetName,
        path: skill.path,
        inVault: Boolean(skill.in_vault) || Object.hasOwn(registry.skills, skill.name),
        managed: await isManagedSkillPath({ vaultPath, device, targetName, skill }),
      });
    }
  }

  return Array.from(byName.values())
    .map((entry) => ({
      ...entry,
      managedTargets: [...entry.managedTargets].sort(),
      detectedTargets: entry.detectedTargets.sort((a, b) => a.targetName.localeCompare(b.targetName) || a.path.localeCompare(b.path)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function localSkillLabel(skill) {
  const localTargets = [...new Set(skill.detectedTargets.map((target) => {
    if (!target.path || target.path === skill.name) return target.targetName;
    return `${target.targetName}/${target.path}`;
  }))];
  const parts = [];
  const managedTargets = [...skill.managedTargets];
  if (skill.globalInstalled) managedTargets.unshift('global');
  if (managedTargets.length) parts.push(`managed: ${managedTargets.join(', ')}`);
  if (localTargets.length) parts.push(`local: ${localTargets.join(', ')}`);
  parts.push(skill.inVault ? 'in vault' : 'local only');
  return `${skill.name}  [${parts.join(' | ')}]`;
}

function localSkillTargetSummary(skill) {
  const targets = new Set([
    ...(skill.globalInstalled ? ['global'] : []),
    ...skill.managedTargets,
    ...skill.detectedTargets.map((target) => target.targetName),
  ]);
  return [...targets].sort().join(', ');
}

async function groupsCommand(rest) {
  const config = await configured();
  await loadGroupsConfig(config.repoPath);
  await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: true });
  await refreshChangedRegistryEntries(config.repoPath);
  const result = await generateGroups({ vaultPath: config.repoPath, write: true });
  await checkVault(config.repoPath);
  await commitAllIfChanged(config.repoPath, 'docs: update skill groups');
  await checkVaultForPush(config.repoPath);
  await push(config.repoPath);
  console.log(`Generated skill groups for ${result.skillCount} skills across ${result.packCount} packs.`);
  console.log(`Files: ${result.files.join(', ')}`);
  if (hasFlag(rest, '--summary')) {
    console.log(`Sources: ${Object.entries(result.sourceCounts).map(([source, count]) => `${source}=${count}`).join(', ')}`);
  }
}

async function loadPack(config, packName) {
  assertSafePathSegment(packName, 'Pack name');
  const packPath = path.join(config.repoPath, 'packs', `${packName}.json`);
  if (!await exists(packPath)) {
    throw new Error(`Pack not found: ${packName}. Run: skillsync groups`);
  }
  const pack = await readJson(packPath);
  if (!pack?.name || !Array.isArray(pack.skills)) {
    throw new Error(`Invalid pack manifest: ${packPath}`);
  }
  return pack;
}

async function listPacks(config) {
  const packsDir = path.join(config.repoPath, 'packs');
  const entries = await readdir(packsDir).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries.filter((name) => name.endsWith('.json')).sort();
}

async function packCommand(rest) {
  const sub = rest[0];
  const targets = sub === 'install' ? parseTargets(rest.slice(2)) : undefined;
  const config = await configured({ initialize: sub !== 'list' });
  if (sub === 'list') {
    const packs = await listPacks(config);
    for (const file of packs) {
      const pack = await readJson(path.join(config.repoPath, 'packs', file));
      console.log(`${pack.name}\t${pack.skills.length} skills\t${pack.title || ''}`);
    }
    return;
  }
  if (sub === 'show') {
    const packName = rest[1];
    const pack = await loadPack(config, packName);
    console.log(`${pack.title || pack.name} (${pack.skills.length} skills)`);
    if (pack.description) console.log(pack.description);
    for (const skill of pack.skills) console.log(`- ${skill}`);
    return;
  }
  if (sub === 'install') {
    const pack = await loadPack(config, rest[1]);
    if (!pack.skills.length) {
      if (targets) validateRequestedTargets(await loadLocalDevice(config.repoPath, config.deviceId), targets);
      console.log(`Pack ${pack.name} has no skills.`);
      return;
    }
    await installSkills({ vaultPath: config.repoPath, deviceId: config.deviceId, skillNames: pack.skills, targets });
    await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
    for (const skillName of pack.skills) {
      console.log(`Installed ${skillName}${targets ? ` -> ${targets.join(', ')}` : ''}`);
    }
    console.log(`Installed pack ${pack.name} (${pack.skills.length} skills).`);
  }
}

function projectionDetailsBySkill(projections) {
  const bySkill = new Map();
  for (const projection of projections) {
    if (!bySkill.has(projection.skillName)) bySkill.set(projection.skillName, []);
    bySkill.get(projection.skillName).push(projection);
  }
  return bySkill;
}

function projectionDetailLabel(projection) {
  const destination = projection.destination || '(unknown destination)';
  const source = projection.source || '(not in vault)';
  const prefix = `${projection.targetName}: ${destination}`;
  if (projection.status === 'ok') {
    if (projection.mode === 'copy') return `${prefix} (copy from ${source})`;
    return `${prefix} -> ${source}`;
  }
  if (projection.status === 'missing') return `${prefix} (missing; run skillsync sync)`;
  if (projection.status === 'wrong-source') {
    const resolved = projection.resolved ? ` -> ${projection.resolved}` : '';
    return `${prefix}${resolved} (wrong SkillSync source; run skillsync sync)`;
  }
  if (projection.status === 'drifted') {
    return `${prefix} (local changes; review them or run skillsync sync --discard-local-changes)`;
  }
  if (projection.status === 'outdated') return `${prefix} (outdated; run skillsync sync)`;
  if (projection.status === 'unmanaged') return `${prefix} (unmanaged path; SkillSync will not overwrite it automatically)`;
  if (projection.status === 'unknown-target') return `${projection.targetName}: unknown target in this device manifest`;
  if (projection.status === 'not-in-vault') return `${projection.targetName}: ${projection.skillName} is no longer in the vault`;
  return `${prefix} (${projection.status})`;
}

async function requireKnownDevice(vaultPath, deviceId) {
  const devices = await listDevices(vaultPath);
  const device = devices.find((candidate) => candidate.device_id === deviceId);
  if (!device) throw new Error(`Unknown device: ${deviceId}`);
  return device;
}

function requestedDeviceId(config, rest) {
  return flagValue(rest, '--device', flagValue(rest, '-d', config.deviceId));
}

// Pulls without publishing, so an edit that then fails validation pushes nothing.
async function pullBeforeRemoteEdit(config, deviceId) {
  if (deviceId === config.deviceId) return;
  await syncVault({
    vaultPath: config.repoPath,
    pull: true,
    pushChanges: false,
  });
}

function deviceApplyState(device) {
  return device.applied_generation === device.desired_generation
    ? `applied generation ${device.applied_generation}`
    : `pending generation ${device.desired_generation} (applied ${device.applied_generation})`;
}

async function installedCommand(rest = []) {
  const config = await configured();
  await refreshChangedRegistryEntries(config.repoPath);
  const registry = await loadRegistry(config.repoPath);
  const deviceId = requestedDeviceId(config, rest);
  const device = await requireKnownDevice(config.repoPath, deviceId);
  const localSkills = await localSkillEntries(device, registry, config.repoPath);
  const isLocalDevice = deviceId === config.deviceId;
  const projectionsBySkill = isLocalDevice
    ? projectionDetailsBySkill(await managedProjections({ vaultPath: config.repoPath, deviceId }))
    : new Map();
  if (!localSkills.length) {
    console.log(`No skills are recorded for ${device.display_name}.`);
    return;
  }
  console.log(`${isLocalDevice ? 'Local' : 'Configured'} skills on ${device.display_name} (${deviceApplyState(device)}):`);
  for (const skill of localSkills) {
    console.log(`- ${localSkillLabel(skill)}`);
    for (const projection of projectionsBySkill.get(skill.name) || []) {
      console.log(`  -> ${projectionDetailLabel(projection)}`);
    }
  }
}

function printPluginIssues(state) {
  if (state?.missing?.length) console.log(`  missing: ${state.missing.join(', ')}`);
  if (state?.disabled?.length) console.log(`  disabled: ${state.disabled.join(', ')}`);
  for (const [selector, reason] of state?.failures || []) console.log(`  failed: ${selector} (${reason})`);
  for (const error of state?.errors || []) console.log(`  error: ${error}`);
}

function printPluginSyncMessages(result, prefix = '', { onlyChanged = false } = {}) {
  for (const plugins of [result.plugins, result.claudePlugins]) {
    if (!plugins?.errors?.length || (onlyChanged && !plugins.errorsChanged)) continue;
    const { label } = pluginProvider(plugins.provider);
    for (const error of plugins.errors) console.warn(`${prefix}${label} plugins: ${error}`);
  }
}

async function effectivePluginProfiles(vaultPath, agent, options) {
  const profiles = await listPluginProfiles(vaultPath, agent);
  return Promise.all(profiles.map(async (stored) => {
    const removed = await loadRemovedPlugins(vaultPath, stored.name, agent);
    return { profile: effectivePluginProfile(stored, { ...options, removed }), removed };
  }));
}

async function pluginsCommand(rest = []) {
  const subcommand = rest[0] || 'status';
  const agent = flagValue(rest, '--agent', 'codex');
  const { label, ui, uninstall } = pluginProvider(agent);
  const config = await configured();

  if (subcommand === 'profiles') {
    const [assignments, states] = await Promise.all([
      listPluginAssignments(config.repoPath, agent),
      listPluginStates(config.repoPath, agent),
    ]);
    const profiles = await effectivePluginProfiles(config.repoPath, agent, { assignments, states });
    if (!profiles.length) {
      console.log(`No ${label} plugin profiles are configured.`);
      return;
    }
    for (const { profile } of profiles) {
      console.log(`${profile.name}\t${profile.plugins.length} plugins\tauto-adopt ${profile.auto_adopt ? 'on' : 'off'}`);
    }
    return;
  }

  if (subcommand === 'show') {
    const name = rest[1];
    const [storedProfile, assignments, states, removed] = await Promise.all([
      loadPluginProfile(config.repoPath, name, agent),
      listPluginAssignments(config.repoPath, agent),
      listPluginStates(config.repoPath, agent),
      loadRemovedPlugins(config.repoPath, name, agent),
    ]);
    const profile = effectivePluginProfile(storedProfile, { assignments, states, removed });
    console.log(`${profile.name} (${profile.plugins.length} plugins; auto-adopt ${profile.auto_adopt ? 'on' : 'off'})`);
    for (const selector of profile.plugins) {
      const source = profile.marketplaces?.[selector.slice(selector.lastIndexOf('@') + 1)];
      console.log(source ? `- ${selector} (from ${source})` : `- ${selector}`);
    }
    if (removed.length) console.log(`removed: ${removed.join(', ')}`);
    return;
  }

  if (subcommand === 'import') {
    const name = flagValue(rest, '--name') || rest[1];
    if (!name) {
      throw new Error('Usage: skillsync plugins import --name <profile> [--plugin plugin@marketplace] [--auto-adopt|--no-auto-adopt] [--agent codex|claude]');
    }
    const inspection = await inspectPlugins({ agent });
    if (!inspection.available) throw new Error(inspection.error);
    const importable = importablePluginSelectors(inspection.installed, agent);
    if (!importable.length) {
      throw new Error(`No enabled, user-managed ${label} plugins are installed on this device`);
    }
    const requested = flagList(rest, ['--plugin', '--plugins']);
    if (!requested.length && !hasFlag(rest, '--auto-adopt') && !process.stdin.isTTY) {
      throw new Error('Non-interactive plugin import requires --plugin plugin@marketplace');
    }
    let selected = requested;
    if (!selected.length && hasFlag(rest, '--auto-adopt')) selected = importable;
    if (!selected.length) {
      const { checkbox } = await import('@inquirer/prompts');
      selected = await promptWithEscape(checkbox({
        message: `Which ${label} plugins should this profile manage?`,
        choices: importable.map((selector) => ({ name: selector, value: selector })),
      }), []);
    }
    if (!selected.length) return;
    const unknown = selected.filter((selector) => !importable.includes(selector));
    if (unknown.length) {
      throw new Error(`Plugins are not enabled user-managed installs on this device: ${unknown.join(', ')}`);
    }
    await syncVault({ vaultPath: config.repoPath, pushChanges: false });
    const existing = await loadPluginProfile(config.repoPath, name, agent).catch((error) => {
      if (error.message === `Plugin profile not found: ${name}`) return null;
      throw error;
    });
    let autoAdopt = existing?.auto_adopt ?? false;
    if (hasFlag(rest, '--auto-adopt')) autoAdopt = true;
    if (hasFlag(rest, '--no-auto-adopt')) autoAdopt = false;
    const profile = await savePluginProfile({
      vaultPath: config.repoPath,
      name,
      plugins: selected,
      marketplaces: inspection.marketplaces,
      autoAdopt,
      agent,
    });
    const removed = await loadRemovedPlugins(config.repoPath, profile.name, agent);
    await saveRemovedPlugins({
      vaultPath: config.repoPath,
      profile: profile.name,
      plugins: removed.filter((selector) => !profile.plugins.includes(selector)),
      agent,
    });
    await assignPluginProfile({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      profile: profile.name,
      agent,
    });
    await syncVault({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      pull: false,
    });
    console.log(`Imported ${profile.plugins.length} ${label} plugins into ${profile.name}, assigned it to ${config.deviceId}, and set auto-adopt ${profile.auto_adopt ? 'on' : 'off'}.`);
    return;
  }

  if (subcommand === 'use') {
    const profile = rest[1];
    const deviceId = requestedDeviceId(config, rest);
    await pullBeforeRemoteEdit(config, deviceId);
    await requireKnownDevice(config.repoPath, deviceId);
    await assignPluginProfile({ vaultPath: config.repoPath, deviceId, profile, agent });
    const synced = await syncVault({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      pull: false,
      retryFailedPlugins: true,
    });
    const plugins = agent === 'claude' ? synced.claudePlugins : synced.plugins;
    if (deviceId === config.deviceId) {
      if (plugins?.available && plugins.applied_profile === profile) {
        console.log(`Applied ${label} plugin profile ${profile} on ${deviceId}. Start a new ${label} session to load its plugins.`);
        for (const error of plugins.errors) console.log(`  error: ${error}`);
        return;
      }
      console.log(`${label} plugin profile ${profile} is pending on ${deviceId}.`);
      printPluginIssues(plugins);
      console.log(`Install or enable required plugins in ${ui}, resolve any errors above, then run skillsync sync.`);
      return;
    }
    console.log(`Assigned ${label} plugin profile ${profile} to ${deviceId}; it will apply on that device's next sync.`);
    return;
  }

  if (subcommand === 'auto-adopt') {
    const name = rest[1];
    const value = rest[2];
    const enabled = parseOnOff(value);
    await syncVault({ vaultPath: config.repoPath, pushChanges: false });
    await setPluginProfileAutoAdopt({
      vaultPath: config.repoPath,
      name,
      enabled,
      agent,
    });
    await syncVault({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      pull: false,
    });
    console.log(`Plugin auto-adoption for ${name}: ${enabled ? 'on' : 'off'}`);
    return;
  }

  if (subcommand === 'remove') {
    const selector = rest[1];
    await syncVault({ vaultPath: config.repoPath, pushChanges: false });
    const removed = await removePluginFromProfile({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      selector,
      agent,
    });
    await syncVault({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      pull: false,
    });
    // 0.14.0 syncs Codex profiles but knows nothing of removals, so its auto-adoption re-adds them.
    console.log(`Removed ${selector} from ${label} plugin profile ${removed.profile}. ${agent === 'codex'
      ? 'Devices on skillsync 0.14.0 or older ignore removals and can add it back through auto-adoption until they upgrade; newer devices will not install it.'
      : 'Devices will no longer install it.'}`);
    if (removed.installedOn.length) {
      console.log(`It is still installed on ${removed.installedOn.join(', ')}. To uninstall it, run this on each of them: ${uninstall} ${selector}`);
    }
    return;
  }

  const warnings = [];
  const [assignments, states, devices, localInspection, localState] = await Promise.all([
    listPluginAssignments(config.repoPath, agent),
    listPluginStates(config.repoPath, agent, warnings),
    listDevices(config.repoPath),
    inspectPlugins({ agent }),
    loadLocalPluginState(config.repoPath, agent),
  ]);
  const profiles = await effectivePluginProfiles(config.repoPath, agent, {
    assignments,
    states,
    deviceId: config.deviceId,
    installed: localInspection.available ? localInspection.installed : null,
    marketplaces: localInspection.marketplaces,
  });
  const profileByName = new Map(profiles.map(({ profile }) => [profile.name, profile]));
  const assignmentByDevice = new Map(assignments.map((assignment) => [assignment.device_id, assignment]));
  const stateByDevice = new Map(states.map((state) => [state.device_id, state]));
  console.log(`${label} plugin profiles:`);
  if (!profiles.length) console.log('- none');
  for (const { profile, removed } of profiles) {
    console.log(`- ${profile.name}: ${profile.plugins.length} plugins (auto-adopt ${profile.auto_adopt ? 'on' : 'off'})`);
    if (removed.length) console.log(`  removed: ${removed.join(', ')}`);
  }
  console.log('Devices:');
  for (const device of devices) {
    const assignment = assignmentByDevice.get(device.device_id);
    const profile = assignment ? profileByName.get(assignment.profile) : null;
    let state = stateByDevice.get(device.device_id);
    if (device.device_id === config.deviceId) {
      const installedBySelector = new Map(
        localInspection.installed.map((plugin) => [plugin.selector, plugin]),
      );
      const missing = profile?.plugins.filter((selector) => !installedBySelector.has(selector)) || [];
      const disabled = profile?.plugins.filter(
        (selector) => installedBySelector.get(selector)?.enabled === false,
      ) || [];
      const applied = Boolean(
        assignment
        && profile
        && localInspection.available
        && !missing.length
        && !disabled.length,
      );
      const profileHash = profile ? pluginProfileHash(profile) : null;
      state = {
        ...state,
        available: localInspection.available,
        installed: localInspection.installed,
        applied_profile: applied ? assignment.profile : null,
        applied_profile_hash: applied ? profileHash : null,
        missing,
        disabled,
        failures: Object.entries(localState.failed)
          .filter(([selector, failure]) => failure?.profile_hash === profileHash && missing.includes(selector))
          .map(([selector, failure]) => [selector, failure.reason]),
        errors: [...new Set([
          ...(localInspection.error ? [localInspection.error] : []),
          ...localState.warnings,
          ...localState.update_errors,
          ...warnings,
        ])],
      };
    }
    const desired = assignment?.profile || 'unmanaged';
    const missing = state?.missing?.length || 0;
    const disabled = state?.disabled?.length || 0;
    const applied = Boolean(
      assignment
      && profile
      && state?.applied_profile === assignment.profile
      && state?.applied_profile_hash === pluginProfileHash(profile)
      && !missing
      && !disabled,
    );
    const status = assignment ? applied ? 'applied' : 'pending' : 'observed only';
    console.log(`- ${device.device_id}: ${desired} (${status}; ${state?.installed?.length || 0} installed)`);
    printPluginIssues(state);
    const auth = (state?.installed || [])
      .filter((plugin) => profile?.plugins.includes(plugin.selector) && plugin.auth_policy)
      .map((plugin) => `${plugin.selector} (${plugin.auth_policy})`);
    if (auth.length) console.log(`  authentication may be required: ${auth.join(', ')}`);
  }
}

async function matrixCommand(rest = []) {
  const config = await configured();
  if (hasFlag(rest, '--edit')) {
    if (!process.stdin.isTTY) {
      throw new Error('The matrix editor needs an interactive terminal. Run: skillsync matrix --edit');
    }
    return matrixEditorScreen(config);
  }
  await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: true });
  const registry = await loadRegistry(config.repoPath);
  const devices = await listDevices(config.repoPath);
  console.log(renderSkillDeviceMatrix({
    skills: Object.keys(registry.skills),
    devices,
    maxWidth: process.stdout.columns || 120,
  }));
}

async function instructionsCommand(rest = []) {
  const subcommand = rest[0] || 'status';
  const config = await loadConfig();
  const targetDeviceId = flagValue(rest, '--device', config.deviceId);
  if ((subcommand === 'use' || subcommand === 'use-device') && targetDeviceId !== config.deviceId && hasFlag(rest, '--path')) {
    throw new Error('--path applies only to the current device. Set it on the destination device.');
  }
  await configured({ config });
  const report = subcommand === 'status' || subcommand === 'profiles';
  // Changing commands publish only after they succeed.
  await syncInstructionChanges(config, { pull: true, apply: report, pushChanges: report });

  if (subcommand === 'status' || subcommand === 'profiles') {
    const [profiles, reportedDevices, localDevice] = await Promise.all([
      listGlobalInstructionProfiles(config.repoPath),
      listDevices(config.repoPath),
      loadLocalDevice(config.repoPath, config.deviceId),
    ]);
    const devices = reportedDevices.map((device) => (
      device.device_id === config.deviceId ? localDevice : device
    ));
    if (!profiles.length) {
      console.log('No global instruction profiles are configured.');
    } else {
      console.log('Global instruction profiles:');
      for (const profile of profiles) {
        const assigned = devices
          .filter((device) => device.instructions.agents?.profile === profile.id)
          .map((device) => device.device_id);
        const suffix = assigned.length ? ` [${assigned.join(', ')}]` : ' [unassigned]';
        console.log(`- ${profile.id}: ${profile.hash.slice(0, 19)}${suffix}`);
      }
    }
    console.log('Devices:');
    for (const device of devices) {
      const agents = device.instructions.agents;
      if (!agents?.profile) {
        const capability = (device.instructions.version || 0) >= 1
          ? ''
          : ' (upgrade and sync required before remote assignment)';
        const suffix = agents?.applied_profile
          ? ` (pending disable; applied: ${agents.applied_profile})`
          : capability;
        console.log(`- ${device.device_id}: off${suffix}`);
        continue;
      }
      let state = agents.profile === agents.applied_profile
        ? 'applied'
        : `pending (applied: ${agents.applied_profile || 'off'})`;
      if (device.device_id === config.deviceId && agents.profile === agents.applied_profile) {
        const inspections = await Promise.all((agents.paths || []).map((targetPath) => (
          inspectGlobalInstructions({
            vaultPath: config.repoPath,
            profile: agents.profile,
            targetPath,
          })
        )));
        state = inspections.every((inspected) => inspected.destinationOwned)
          ? 'synced'
          : 'needs repair';
      }
      const paths = agents.paths?.length ? ` -> ${agents.paths.join(', ')}` : '';
      console.log(`- ${device.device_id}: ${agents.profile} (${state})${paths}`);
    }
    const currentDevice = devices.find((device) => device.device_id === config.deviceId);
    const includeClaude = currentDevice
      ? await deviceHasClaude()
      : false;
    const discovered = await discoverGlobalInstructions({
      vaultPath: config.repoPath,
      configuredPaths: currentDevice?.instructions.agents?.paths || [],
      providerPaths: globalInstructionProviderPaths(process.env, { includeClaude }),
    });
    console.log(`Global files on ${config.deviceId}:`);
    for (const entry of discovered) {
      const state = entry.profile
        ? `profile ${entry.profile}`
        : entry.hash
          ? `unmanaged ${entry.hash.slice(0, 19)}`
          : entry.exists
            ? 'broken or unreadable'
            : 'missing';
      console.log(`- ${entry.provider}: ${entry.path} (${state})`);
    }
    return;
  }
  if (subcommand === 'import') {
    const device = await loadLocalDevice(config.repoPath, config.deviceId);
    const explicitSource = hasFlag(rest, '--from') || hasFlag(rest, '--path');
    const sourcePath = flagValue(
      rest,
      '--from',
      flagValue(rest, '--path', device.instructions.agents?.path || DEFAULT_GLOBAL_INSTRUCTIONS_PATH),
    );
    const targetPaths = flagList(rest, ['--to']);
    const result = await importGlobalInstructionsProfile({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      profile: flagValue(rest, '--name', config.deviceId),
      sourcePath,
      targetPaths: targetPaths.length
        ? targetPaths
        : explicitSource
          ? [sourcePath]
          : device.instructions.agents?.paths?.length
          ? device.instructions.agents.paths
          : [sourcePath],
      separate: hasFlag(rest, '--separate'),
    });
    await syncInstructionChanges(config);
    console.log(result.deduplicated
      ? `Matched existing profile: ${result.profile}`
      : `Imported global instructions profile: ${result.profile}`);
    for (const preserved of result.backups) {
      console.log(`Preserved previous local path: ${preserved.backup}`);
    }
    return;
  }
  if (subcommand === 'use' || subcommand === 'use-device') {
    let profile = rest[1];
    if (subcommand === 'use-device') {
      const sourceDeviceId = rest[1];
      const sourceDevice = await requireKnownDevice(config.repoPath, sourceDeviceId);
      profile = sourceDevice.instructions.agents?.profile;
      if (!profile) throw new Error(`${sourceDeviceId} is not using a global instructions profile`);
    }
    await requireKnownDevice(config.repoPath, targetDeviceId);
    if (targetDeviceId === config.deviceId) {
      const targetPath = flagValue(rest, '--path');
      const result = await selectGlobalInstructionsProfile({
        vaultPath: config.repoPath,
        deviceId: targetDeviceId,
        profile,
        targetPaths: targetPath ? [targetPath] : undefined,
      });
      for (const preserved of result.backups) {
        console.log(`Preserved previous local path: ${preserved.backup}`);
      }
    } else {
      await assignGlobalInstructionsProfile({
        vaultPath: config.repoPath,
        deviceId: targetDeviceId,
        profile,
      });
    }
    await syncInstructionChanges(config);
    console.log(`Assigned ${targetDeviceId} to global instructions profile ${profile}.`);
    return;
  }
  if (subcommand === 'fork') {
    const result = await forkGlobalInstructionsProfile({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      profile: rest[1] || flagValue(rest, '--name', config.deviceId),
    });
    await syncInstructionChanges(config);
    console.log(`Forked global instructions into profile ${result.profile}.`);
    return;
  }
  if (subcommand === 'link') {
    const targetPath = rest[1];
    const result = await addGlobalInstructionsPath({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      targetPath,
    });
    await syncInstructionChanges(config);
    for (const preserved of result.backups) {
      console.log(`Preserved previous local path: ${preserved.backup}`);
    }
    console.log(`Linked ${targetPath} to profile ${result.profile}.`);
    return;
  }
  if (subcommand === 'unlink') {
    const targetPath = rest[1];
    const result = await removeGlobalInstructionsPath({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      targetPath,
    });
    await syncInstructionChanges(config);
    console.log(`Unlinked ${result.destination}; a standalone local copy remains.`);
    return;
  }
  if (subcommand === 'enable') {
    const targetPath = flagValue(rest, '--path', DEFAULT_GLOBAL_INSTRUCTIONS_PATH);
    const fromLocal = hasFlag(rest, '--from-local');
    const useVault = hasFlag(rest, '--use-vault');
    const profiles = await listGlobalInstructionProfiles(config.repoPath);
    let strategy = fromLocal
      ? 'from-local'
      : useVault
        ? 'use-vault'
        : !profiles.length
          ? 'from-local'
          : undefined;
    let profile = flagValue(
      rest,
      '--profile',
      strategy === 'from-local' ? config.deviceId : 'shared',
    );
    const inspected = await inspectGlobalInstructions({
      vaultPath: config.repoPath,
      profile,
      targetPath,
    });
    if (!fromLocal
      && !useVault
      && inspected.canonicalExists
      && inspected.destinationExists
      && !inspected.destinationOwned
      && !inspected.sameContents
      && process.stdin.isTTY) {
      const { select } = await import('@inquirer/prompts');
      const cursorRule = isCursorRulePath(targetPath);
      strategy = await promptWithEscape(select({
        message: cursorRule
          ? 'Your local Cursor rule differs from the selected profile. Use the profile?'
          : 'Your local and vault AGENTS.md files differ. Which should become canonical?',
        loop: false,
        choices: [
          ...(cursorRule ? [] : [{ name: 'Use this device’s local AGENTS.md', value: 'from-local' }]),
          {
            name: cursorRule ? 'Use the profile and preserve a local backup' : 'Use the vault AGENTS.md on this device',
            value: 'use-vault',
          },
          { name: 'Cancel', value: 'cancel' },
        ],
      }), 'cancel');
      if (strategy === 'cancel') return;
      if (strategy === 'from-local' && !hasFlag(rest, '--profile')) {
        profile = config.deviceId;
      }
    }
    const result = await enableGlobalInstructions({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      targetPath,
      strategy,
      profile,
    });
    await syncInstructionChanges(config);
    console.log(`Global AGENTS.md profile enabled: ${result.profile}`);
    console.log(`Local path: ${result.destination}`);
    console.log(`Profile file: ${result.source}`);
    if (result.backup) console.log(`Preserved previous local path: ${result.backup}`);
    return;
  }
  if (subcommand === 'disable') {
    const targetDevice = await requireKnownDevice(config.repoPath, targetDeviceId);
    if (targetDeviceId !== config.deviceId && (targetDevice.instructions.version || 0) < 1) {
      throw new Error(`${targetDeviceId} must sync with a profile-capable SkillSync version first`);
    }
    const result = targetDeviceId === config.deviceId
      ? await disableGlobalInstructions({
        vaultPath: config.repoPath,
        deviceId: config.deviceId,
      })
      : await setGlobalInstructionsProfile({
        vaultPath: config.repoPath,
        deviceId: targetDeviceId,
        profile: null,
      }).then(() => ({ disabled: true, destinations: [] }));
    await syncInstructionChanges(config);
    if (targetDeviceId !== config.deviceId) {
      console.log(`Queued global AGENTS.md disable for ${targetDeviceId}; it will apply on that device's next sync.`);
      return;
    }
    console.log(result.disabled
      ? `Global AGENTS.md sync disabled for ${targetDeviceId}. Standalone local copies remain.`
      : `Global AGENTS.md sync was not configured on ${targetDeviceId}.`);
    return;
  }
}

function instructionSyncMessages(result) {
  const messages = [];
  for (const conflict of result.instructionProviderConflicts || []) {
    messages.push({
      level: 'warn',
      text: `Claude instructions differ and remain unmanaged: ${conflict}. Import or link that path explicitly to resolve it.`,
    });
  }
  for (const backup of result.instructionProviderBackups || []) {
    messages.push({
      level: 'log',
      text: `Preserved matching Claude instructions before linking: ${backup}.`,
    });
  }
  if (result.prunedInstructionProfiles?.length) {
    messages.push({
      level: 'log',
      text: `Removed unused instruction profiles: ${result.prunedInstructionProfiles.join(', ')}.`,
    });
  }
  return messages;
}

function printInstructionSyncMessages(result, prefix = '') {
  for (const message of instructionSyncMessages(result)) {
    console[message.level](`${prefix}${message.text}`);
  }
}

async function syncInstructionChanges(config, { pull = false, apply = true, pushChanges = true } = {}) {
  const result = await syncVault({
    vaultPath: config.repoPath,
    deviceId: apply ? config.deviceId : undefined,
    pull,
    pushChanges,
  });
  printInstructionSyncMessages(result);
  return result;
}

async function diffSummary(leftPath, rightPath) {
  try {
    const { stdout } = await git(['diff', '--no-index', '--stat', '--', leftPath, rightPath]);
    return stdout.trim();
  } catch (error) {
    return String(error.message).replace(/^git .* failed \(\d+\)\n/, '').trim();
  }
}

async function targetsMatchingSourcePath({ config, skillName, sourcePath, preferredTargets }) {
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const candidates = preferredTargets?.length ? preferredTargets : Object.keys(device.targets || {});
  const resolvedSource = path.resolve(sourcePath);
  if (path.basename(resolvedSource) !== skillName) return [];
  // Comparing parents keeps unmanaged leaf symlinks from approving outside sources.
  const sourceParent = await realpath(path.dirname(resolvedSource));
  const matching = [];
  for (const targetName of candidates) {
    const targetConfig = device.targets?.[targetName];
    if (!targetConfig) continue;
    const targetRoot = await realpath(path.resolve(expandHome(targetConfig.path))).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (sourceParent === targetRoot) matching.push(targetName);
  }
  return matching;
}

async function installManagedSkill({ config, skillName, targets, sourcePath }) {
  if (!targets?.length) return { installed: false, replacedTarget: null, replaceUnmanagedPaths: [] };
  await ensureSkillInRegistry(config.repoPath, skillName);
  await installSkill({ vaultPath: config.repoPath, deviceId: config.deviceId, skillName, targets });
  const matchingTargets = sourcePath ? await targetsMatchingSourcePath({ config, skillName, sourcePath, preferredTargets: targets }) : [];
  const replaceUnmanagedPaths = matchingTargets.length && await exists(sourcePath)
    ? [path.resolve(sourcePath)]
    : [];
  return {
    installed: true,
    replacedTarget: matchingTargets[0] || null,
    replaceUnmanagedPaths,
  };
}

async function chooseConflictAction({ rest, skillName, canUseVault }) {
  const explicit = flagValue(rest, '--conflict');
  if (explicit) return explicit;
  if (!process.stdin.isTTY) return 'skip';
  const { select } = await import('@inquirer/prompts');
  return promptWithEscape(select({
    message: `${skillName} already exists in the vault with different content. What should SkillSync do?`,
    loop: false,
    pageSize: 4,
    choices: [
      { name: canUseVault ? 'Keep vault version and replace local with vault-managed projection' : 'Keep vault version and skip this local copy', value: 'use-vault' },
      { name: 'Overwrite vault with this local/source version', value: 'overwrite-vault' },
      { name: 'Save this local/source version under a different name', value: 'rename' },
      { name: 'Skip for now', value: 'skip' },
    ],
  }), 'skip');
}

async function renamedSkillName({ rest, currentName }) {
  const explicit = flagValue(rest, '--as') || flagValue(rest, '--name');
  if (explicit && explicit !== currentName) return explicit;
  if (!process.stdin.isTTY) throw new Error(`--conflict rename requires --as <new-name> for ${currentName}`);
  const { input } = await import('@inquirer/prompts');
  return input({ message: `New vault name for ${currentName}:`, default: `${currentName}-local` });
}

async function addSkillWithConflictResolution({ config, sourcePath, name, rest = [], targets = [] }) {
  const comparison = await compareSkillToVault({ vaultPath: config.repoPath, sourcePath, name });
  if (comparison.status === 'new') {
    const added = await addSkillToVault({ vaultPath: config.repoPath, sourcePath, name });
    const managed = await installManagedSkill({ config, skillName: added.name, targets, sourcePath });
    return {
      name: added.name,
      status: managed.replacedTarget ? 'added-and-linked' : 'added',
      replaceUnmanagedPaths: managed.replaceUnmanagedPaths,
    };
  }

  if (comparison.status === 'identical') {
    const managed = await installManagedSkill({ config, skillName: comparison.name, targets, sourcePath });
    return {
      name: comparison.name,
      status: managed.replacedTarget ? 'consolidated' : 'identical',
      replaceUnmanagedPaths: managed.replaceUnmanagedPaths,
    };
  }

  console.log(`\n${comparison.name} already exists in the vault with different content.`);
  const summary = await diffSummary(comparison.path, sourcePath);
  if (summary) console.log(`Diff summary:\n${summary}\n`);
  const action = await chooseConflictAction({ rest, skillName: comparison.name, canUseVault: Boolean(targets.length) });

  if (action === 'skip') {
    return { name: comparison.name, status: 'skipped-conflict' };
  }

  if (action === 'use-vault') {
    if (!targets.length) {
      console.log(`Keeping vault version for ${comparison.name}; local/source copy was left unchanged because no matching local target is configured.`);
      return { name: comparison.name, status: 'kept-vault' };
    }
    const managed = await installManagedSkill({ config, skillName: comparison.name, targets, sourcePath });
    return {
      name: comparison.name,
      status: managed.replacedTarget ? 'replaced-local-with-vault' : 'kept-vault',
      replaceUnmanagedPaths: managed.replaceUnmanagedPaths,
    };
  }

  if (action === 'overwrite-vault') {
    const added = await addSkillToVault({ vaultPath: config.repoPath, sourcePath, name, overwrite: true });
    const managed = await installManagedSkill({ config, skillName: added.name, targets, sourcePath });
    return {
      name: added.name,
      status: managed.replacedTarget ? 'overwritten-and-linked' : 'overwritten',
      replaceUnmanagedPaths: managed.replaceUnmanagedPaths,
    };
  }

  if (action === 'rename') {
    const newName = await renamedSkillName({ rest, currentName: comparison.name });
    const added = await addSkillToVault({ vaultPath: config.repoPath, sourcePath, name: newName });
    await installManagedSkill({ config, skillName: added.name, targets });
    return { name: added.name, status: 'renamed' };
  }

  return { name: comparison.name, status: 'skipped-conflict' };
}

function resultSummary(result) {
  const labels = {
    added: 'added to vault',
    'added-and-linked': 'added to vault and linked locally',
    identical: 'already identical in vault',
    consolidated: 'already identical; local folder consolidated to vault link',
    'skipped-conflict': 'skipped because vault version differs',
    'kept-vault': 'kept vault version',
    'replaced-local-with-vault': 'replaced local folder with vault version',
    overwritten: 'overwrote vault with source version',
    'overwritten-and-linked': 'overwrote vault and linked locally',
    renamed: 'saved under a different vault name',
  };
  return `${result.name}: ${labels[result.status] || result.status}`;
}

async function addSkill(rest) {
  const source = rest[0];
  const sourcePath = expandHome(source);
  if (hasFlag(rest, '--no-install') && (parseTargets(rest) || hasFlag(rest, '--all-targets'))) {
    throw new Error('--no-install cannot be combined with install destinations');
  }

  if (isRemoteSkillSource(source) && !await exists(sourcePath)) {
    return addRemoteSkills(source, rest);
  }

  const remoteOnly = ['--list', '-l', '--skill', '-s', '--full-depth'].find((flag) => hasFlag(rest, flag));
  if (remoteOnly) throw new Error(`${remoteOnly} requires a Git source. A local source must be a single skill folder.`);
  const config = await configured();
  const targets = await chooseInstallTargets(config, rest);
  const result = await addSkillWithConflictResolution({
    config,
    sourcePath,
    name: flagValue(rest, '--name'),
    rest,
    targets,
  });
  await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: false,
    replaceUnmanagedPaths: result.replaceUnmanagedPaths,
  });
  console.log(resultSummary(result));
}

async function addRemoteSkills(source, rest) {
  const wanted = flagList(rest, ['--skill', '-s']);
  const name = flagValue(rest, '--name');
  const listOnly = hasFlag(rest, '--list') || hasFlag(rest, '-l');
  const fullDepth = hasFlag(rest, '--full-depth');
  const cloned = await cloneSkillSource(source);
  try {
    const discovered = await discoverSkillFolders(cloned.path, { fullDepth });
    if (!discovered.length) throw new Error(`No SKILL.md files found in ${source}`);
    const matching = selectDiscoveredSkills(discovered, wanted);

    if (listOnly) {
      console.log(`Found ${matching.length} skill${matching.length === 1 ? '' : 's'} in ${source}:`);
      for (const skill of matching) console.log(`- ${skill.name} (${skill.relative})`);
      return;
    }

    let selected = matching;
    if (!wanted.length && matching.length > 1 && process.stdin.isTTY) {
      const { checkbox } = await import('@inquirer/prompts');
      selected = await checkbox({
        message: `Select skills to add from ${source}`,
        choices: matching.map((skill) => ({ name: `${skill.name} (${skill.relative})`, value: skill })),
      });
    }
    if (!selected.length) {
      console.log('No skills selected.');
      return;
    }
    if (name && selected.length !== 1) {
      throw new Error('--name requires exactly one selected skill; use --skill to select one');
    }

    const config = await configured();
    const targets = await chooseInstallTargets(config, rest);
    const results = [];
    for (const skill of selected) {
      const result = await addSkillWithConflictResolution({
        config,
        sourcePath: skill.path,
        name: name || skill.name,
        rest,
        targets,
      });
      results.push(result);
    }
    await syncVault({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      pull: false,
      replaceUnmanagedPaths: results.flatMap((result) => result.replaceUnmanagedPaths || []),
    });

    console.log(`Processed ${results.length} skill${results.length === 1 ? '' : 's'} from ${source}:`);
    for (const result of results) console.log(`- ${resultSummary(result)}`);
  } finally {
    await cloned.cleanup();
  }
}

async function importSkills(rest) {
  const importSource = importSourceForAgent(rest[0]);
  const config = await configured();
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const found = [];
  for (const skill of await discoverSkillFolders(expandHome(importSource.root), { skipVendor: true })) {
    const managed = await Promise.all(Object.keys(device.targets).map((targetName) => isManagedSkillPath({
      vaultPath: config.repoPath,
      device,
      targetName,
      // Projections keep their vault folder name when frontmatter retains the original name.
      skill: { name: path.basename(skill.path), path: skill.path },
    })));
    if (!managed.includes(true)) found.push(skill);
  }
  if (!found.length) {
    console.log(`No unmanaged ${importSource.label} skills found under ${importSource.root}`);
    return;
  }
  let selected = found;
  if (process.stdin.isTTY) {
    const { checkbox } = await import('@inquirer/prompts');
    selected = await checkbox({
      message: `Select ${importSource.label} skills to import into the vault`,
      choices: found.map((skill) => ({ name: `${skill.name} (${skill.relative})`, value: skill })),
    });
  }
  const results = [];
  for (const skill of selected) {
    const targets = await targetsMatchingSourcePath({
      config,
      skillName: skill.name,
      sourcePath: skill.path,
      preferredTargets: [importSource.name],
    });
    const result = await addSkillWithConflictResolution({
      config,
      sourcePath: skill.path,
      name: skill.name,
      rest,
      targets,
    });
    results.push(result);
    console.log(resultSummary(result));
  }
  await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: false,
    replaceUnmanagedPaths: results.flatMap((result) => result.replaceUnmanagedPaths || []),
  });
}

async function chooseImportSource() {
  const { select } = await import('@inquirer/prompts');
  const names = supportedImportSources();
  return promptWithEscape(select({
    message: 'Import skills from which local agent?',
    loop: false,
    pageSize: names.length,
    choices: names.map((name) => {
      const source = importSourceForAgent(name);
      return { name: `${source.label} (${source.root})`, value: source.name };
    }),
  }));
}

async function install(rest) {
  const skillName = rest[0];
  const config = await loadConfig();
  const deviceId = requestedDeviceId(config, rest);
  const targets = parseTargets(rest);
  await configured({ config });
  await pullBeforeRemoteEdit(config, deviceId);
  await requireKnownDevice(config.repoPath, deviceId);
  await installSkill({ vaultPath: config.repoPath, deviceId, skillName, targets });
  await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
  console.log(deviceId === config.deviceId
    ? `Installed ${skillName} on this device.`
    : `Assigned ${skillName} to ${deviceId}; it will apply on that device's next sync.`);
}

async function uninstall(rest) {
  const skillName = rest[0];
  const config = await loadConfig();
  const deviceId = requestedDeviceId(config, rest);
  const targets = parseTargets(rest);
  await configured({ config });
  await pullBeforeRemoteEdit(config, deviceId);
  const device = await requireKnownDevice(config.repoPath, deviceId);
  // Removing a target the device doesn't have is a typo, not a no-op.
  const unknown = targets?.find((name) => !isGlobalInstallTarget(name) && !Object.hasOwn(device.targets, name));
  if (unknown) throw new Error(`Unknown target on ${deviceId}: ${unknown}`);
  const { removed } = await uninstallSkillAndPrune({
    vaultPath: config.repoPath,
    deviceId,
    skillName,
    targets,
  });
  if (!removed) {
    throw new Error(`No matching assignment for ${skillName} on ${deviceId}${targets ? ` (${targets.join(', ')})` : ''}`);
  }
  await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
  console.log(deviceId === config.deviceId
    ? `Removed ${skillName} from this device.`
    : `Removed the ${skillName} assignment from ${deviceId}; it will apply on that device's next sync.`);
}

async function deleteSkill(rest) {
  const skillName = rest[0];
  const yes = hasFlag(rest, '--yes') || hasFlag(rest, '-y');
  if (!yes && process.stdin.isTTY) {
    const { input } = await import('@inquirer/prompts');
    const typed = await input({ message: `Delete ${skillName} from the vault and all devices? Type the skill name to confirm:` });
    if (typed !== skillName) {
      console.log('Cancelled.');
      return;
    }
  } else if (!yes) {
    throw new Error('Refusing to delete without --yes in non-interactive mode');
  }
  const config = await configured({ initialize: false });
  await syncVault({ vaultPath: config.repoPath, pushChanges: false });
  if (!await deleteSkillFromVault({ vaultPath: config.repoPath, skillName })) {
    throw new Error(`Skill not found in vault: ${skillName}`);
  }
  await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
  console.log(`Deleted ${skillName} from the vault.`);
}

function parseTargets(rest) {
  const targets = flagList(rest, ['--target', '-t']);
  if (hasFlag(rest, '--global') || hasFlag(rest, '-g')) targets.unshift('global');
  return targets.length ? [...new Set(targets)] : undefined;
}

async function chooseInstallTargets(config, rest) {
  const explicit = parseTargets(rest);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const available = Object.keys(device.targets || {}).sort();
  if (explicit?.includes('*') || hasFlag(rest, '--all-targets')) {
    const targets = [...new Set([...available, ...(explicit || []).filter((target) => target !== '*')])];
    if (targets.length) validateRequestedTargets(device, targets);
    return targets;
  }
  if (explicit) {
    validateRequestedTargets(device, explicit);
    return explicit;
  }
  if (hasFlag(rest, '--no-install') || hasFlag(rest, '--yes') || hasFlag(rest, '-y') || !process.stdin.isTTY || !available.length) return [];
  const { checkbox, confirm } = await import('@inquirer/prompts');
  const shouldInstall = await confirm({ message: 'Install on this device now?', default: true });
  if (!shouldInstall) return [];
  return promptWithEscape(checkbox({
    message: 'Choose local targets',
    loop: false,
    pageSize: promptPageSize(available.length, { min: 6, max: 18 }),
    choices: available.map((target) => ({ name: target, value: target, checked: true })),
    instructions: 'Space toggles targets. Enter confirms. Esc cancels.',
  }), []);
}

async function deviceCommand(rest) {
  const config = await configured();
  const sub = rest[0];
  if (sub === 'list') {
    const devices = await listDevices(config.repoPath);
    for (const device of devices) {
      const targets = Object.keys(device.targets || {}).join(', ') || 'no targets';
      console.log(`- ${device.display_name} (${device.device_id})  [${targets} | auto-adopt ${deviceAutoAdoptState(device)} | ${countManagedSkills(device)} managed | ${deviceApplyState(device)}]`);
    }
    return;
  }
  if (sub === 'show') {
    const deviceId = rest[1];
    const device = await requireKnownDevice(config.repoPath, deviceId);
    console.log(`Device: ${device.display_name} (${device.device_id})`);
    console.log(`State: ${deviceApplyState(device)}`);
    console.log(`Managed skills: ${countManagedSkills(device)}`);
    console.log('Targets:');
    for (const [name, targetConfig] of Object.entries(device.targets || {})) {
      const location = targetConfig.path ? `: ${targetConfig.path} (${targetConfig.mode})` : '';
      console.log(`- ${name}${location} [auto-adopt ${targetConfig.auto_import ? 'on' : 'off'}]`);
    }
  }
}

async function target(rest) {
  const sub = rest[0];
  if (sub === 'add') {
    const [, name, targetPath] = rest;
    const scanPath = flagValue(rest, '--scan-path');
    const config = await configured();
    await addTarget({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      name,
      targetPath: path.resolve(expandHome(targetPath)),
      mode: flagValue(rest, '--mode', 'symlink'),
      scanPath: scanPath ? path.resolve(expandHome(scanPath)) : undefined,
      autoImport: hasFlag(rest, '--no-auto-adopt') || hasFlag(rest, '--no-auto-import')
        ? false
        : true,
    });
    await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
    console.log(`Added target ${name}: ${targetPath} (auto-adopt ${hasFlag(rest, '--no-auto-adopt') || hasFlag(rest, '--no-auto-import') ? 'off' : 'on'})`);
    return;
  }
  if (sub === 'remove') {
    const [, name] = rest;
    const config = await configured();
    await removeTargetAndPrune({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      name,
    });
    await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
    console.log(`Removed target ${name}`);
    return;
  }
  if (sub === 'auto-adopt' || sub === 'auto-import') {
    const [, name, value] = rest;
    const config = await configured();
    await setTargetAutoImport({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      name,
      enabled: value === 'on',
    });
    await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
    console.log(`Auto-adoption for ${name}: ${value}`);
  }
}

function deviceAutoAdoptState(device) {
  const values = Object.values(device.targets || {}).map((targetConfig) => Boolean(targetConfig.auto_import));
  if (!values.length) return 'off';
  if (values.every(Boolean)) return 'on';
  if (values.every((value) => !value)) return 'off';
  return 'mixed';
}

async function autoAdoptCommand(rest) {
  const config = await configured();
  const value = rest[0] || 'show';
  if (value === 'show') {
    const device = await loadLocalDevice(config.repoPath, config.deviceId);
    console.log(`Auto-adoption on ${device.display_name}: ${deviceAutoAdoptState(device)}`);
    for (const [name, targetConfig] of Object.entries(device.targets || {})) {
      console.log(`- ${name}: ${targetConfig.auto_import ? 'on' : 'off'}`);
    }
    return;
  }
  const enabled = parseOnOff(value);
  await setDeviceAutoImport({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    enabled,
  });
  await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
  console.log(`Auto-adoption on ${config.deviceId}: ${enabled ? 'on' : 'off'}`);
}

function parseOnOff(value) {
  if (value === 'on' || value === 'true') return true;
  if (value === 'off' || value === 'false') return false;
  throw new Error(`Expected on or off, received: ${value}`);
}

async function policyCommand(rest) {
  const config = await configured();
  const sub = rest[0];
  if (sub === 'show') {
    const vaultConfig = await loadVaultConfig(config.repoPath);
    console.log(`delete-unassigned-skills: ${vaultConfig.policies.delete_unassigned_skills ? 'on' : 'off'}`);
    return;
  }
  if (sub === 'set') {
    const enabled = parseOnOff(rest[2]);
    await setVaultPolicy({
      vaultPath: config.repoPath,
      name: 'delete_unassigned_skills',
      enabled,
    });
    await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
    console.log(`delete-unassigned-skills: ${enabled ? 'on' : 'off'}`);
  }
}

async function syncCommand(rest) {
  const dryRun = hasFlag(rest, '--dry-run');
  const config = await configured({ initialize: !dryRun });
  const discardLocalChanges = hasFlag(rest, '--discard-local-changes');
  if (dryRun) {
    await checkVault(config.repoPath, { verifyRegistry: false });
    const plan = await planLinks({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      discardLocalChanges,
      readOnly: true,
      registry: await buildRegistry(config.repoPath),
    });
    console.log('Dry run uses the current local vault and does not pull remote changes.');
    if (!plan.operations.length) {
      console.log('No skill projection changes.');
      return;
    }
    for (const operation of plan.operations) {
      console.log(`${operation.change} ${operation.type}: ${operation.destination}`);
    }
    return;
  }
  const result = await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: !hasFlag(rest, '--no-pull'),
    discardLocalChanges,
    retryFailedPlugins: true,
    updatePlugins: true,
  });
  for (const adopted of result.autoImported || []) {
    console.log(`Auto-adopted ${adopted.name} from ${adopted.target}.`);
  }
  for (const conflict of result.autoImportConflicts || []) {
    console.log(`Skipped auto-adoption conflict for ${conflict.name} at ${conflict.path}.${conflict.reason ? `\n${conflict.reason}` : ''}`);
  }
  printInstructionSyncMessages(result);
  printPluginSyncMessages(result);
  if (result.prunedSkills?.length) {
    console.log(`Removed unused vault skills: ${result.prunedSkills.join(', ')}.`);
  }
  if (result.restoredSkills?.length) {
    console.log(`Kept vault skills another device started using: ${result.restoredSkills.join(', ')}.`);
  }
  console.log(result.pushed ? 'Synced and pushed changes.' : 'Synced. No local changes to push.');
}

async function scanCommand(rest = []) {
  const config = await configured({ initialize: false });
  await checkVault(config.repoPath, { verifyRegistry: false });
  const report = await inspectTargets({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
  });
  if (hasFlag(rest, '--json')) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`Detected ${report.skills.length} local skill${report.skills.length === 1 ? '' : 's'} on ${report.device_id}.`);
  for (const skill of report.skills) {
    const state = skill.managed ? 'managed' : skill.vendor ? `${skill.vendor}, not offered` : skill.in_vault ? 'in vault' : 'local only';
    const discovered = skill.new ? ', new' : '';
    console.log(`- ${skill.name} [${skill.target}, ${state}${discovered}]`);
  }
}

async function checkCommand() {
  const config = await configured({ initialize: false });
  const result = await checkVault(config.repoPath);
  console.log(`Vault check passed: ${result.skills} skills, ${result.files} files.`);
}

async function rollbackCommand() {
  const config = await configured();
  const result = await rollbackLinks({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
  });
  console.log(`Restored ${result.restored} skill projection${result.restored === 1 ? '' : 's'} from ${result.backupId}.`);
  if (result.replacedPath) console.log(`Copies of the replaced folders are in ${result.replacedPath}.`);
  console.log('Rollback restores files only; it does not change assignments or target settings.');
}

async function doctor() {
  const gitOk = await commandExists('git');
  const ghOk = await commandExists('gh');
  let healthy = gitOk && ghOk;
  console.log(`${gitOk ? '✓' : '✗'} git`);
  console.log(`${ghOk ? '✓' : '✗'} gh`);
  if (ghOk) {
    try { await gh(['auth', 'status']); console.log('✓ gh auth'); }
    catch { console.log('✗ gh auth'); healthy = false; }
  }
  try {
    const config = await loadConfig();
    console.log(`✓ config: ${config.repoPath}`);
    const repoOk = await isGitRepo(config.repoPath);
    healthy &&= repoOk;
    console.log(`${repoOk ? '✓' : '✗'} vault git repo`);
    const result = await checkVault(config.repoPath);
    console.log(`✓ vault checked: ${result.skills} skills, ${result.files} files`);
  } catch (error) {
    console.log(`✗ config/vault: ${error.message}`);
    healthy = false;
  }
  if (!healthy) process.exitCode = 1;
}

async function service() {
  const invocation = await daemonInvocation();
  if (platform() === 'darwin') {
    const plistDir = path.join(homedir(), 'Library', 'LaunchAgents');
    await mkdir(plistDir, { recursive: true });
    const plistPath = path.join(plistDir, 'dev.skillsync.daemon.plist');
    const label = 'dev.skillsync.daemon';
    const plist = renderLaunchAgent({
      label,
      command: invocation.command,
      args: invocation.args,
    });
    await writeFile(plistPath, plist);
    const domain = `gui/${process.getuid()}`;
    await run('launchctl', ['bootout', `${domain}/${label}`]).catch(() => {});
    await bootstrapLaunchAgent({ domain, plistPath });
    await run('launchctl', ['kickstart', '-k', `${domain}/${label}`]);
    console.log(`Installed LaunchAgent: ${plistPath}`);
    return;
  }
  const configHome = process.env.XDG_CONFIG_HOME || '';
  const systemdDir = path.join(
    path.isAbsolute(configHome) ? configHome : path.join(homedir(), '.config'),
    'systemd',
    'user',
  );
  await mkdir(systemdDir, { recursive: true });
  const unitPath = path.join(systemdDir, 'skillsync.service');
  const unit = renderSystemdUserService(invocation);
  await writeFile(unitPath, unit);
  await run('systemctl', ['--user', 'daemon-reload']);
  await run('systemctl', ['--user', 'enable', 'skillsync.service']);
  await run('systemctl', ['--user', 'restart', 'skillsync.service']);
  console.log(`Installed systemd user service: ${unitPath}`);
}

async function daemon(rest) {
  const intervalSeconds = Number(flagValue(rest, '--interval', '120'));
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    throw new Error('Daemon interval must be a positive number of seconds');
  }
  const interval = intervalSeconds * 1000;
  if (interval > 2_147_483_647) {
    throw new Error('Daemon interval must not exceed 2147483.647 seconds');
  }
  const initialConfig = await configured();
  console.log(`SkillSync daemon started for ${initialConfig.repoPath}; interval ${interval / 1000}s`);
  while (true) {
    try {
      const config = await configured();
      const result = await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, updatePlugins: true });
      for (const adopted of result.autoImported || []) {
        console.log(`[${new Date().toISOString()}] auto-adopted ${adopted.name} from ${adopted.target}`);
      }
      for (const conflict of result.autoImportConflicts || []) {
        console.warn(`[${new Date().toISOString()}] auto-adoption conflict for ${conflict.name} at ${conflict.path}${conflict.reason ? `: ${conflict.reason}` : ''}`);
      }
      printInstructionSyncMessages(result, `[${new Date().toISOString()}] `);
      printPluginSyncMessages(result, `[${new Date().toISOString()}] `, { onlyChanged: true });
      if (result.prunedSkills?.length) {
        console.log(`[${new Date().toISOString()}] removed unused vault skills: ${result.prunedSkills.join(', ')}`);
      }
      if (result.restoredSkills?.length) {
        console.log(`[${new Date().toISOString()}] kept vault skills another device started using: ${result.restoredSkills.join(', ')}`);
      }
      console.log(`[${new Date().toISOString()}] synced`);
    } catch (error) {
      console.error(`[${new Date().toISOString()}] sync failed: ${error.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

async function runUi() {
  if (!process.stdin.isTTY) return listSkills();
  const { confirm, input, select } = await import('@inquirer/prompts');
  let config = await loadConfig();
  try {
    config = await configured({ config });
  } catch {
    const shouldSetup = await confirm({ message: 'SkillSync is not set up. Run setup now?', default: true });
    if (!shouldSetup) return;
    await runCommand(['setup']);
    config = await configured();
  }

  while (true) {
    await refreshChangedRegistryEntries(config.repoPath);
    const menuChoices = [
      { name: 'Browse/install skills', value: 'skills', description: 'Select multiple vault skills to install or remove here.' },
      { name: 'Installed on this device', value: 'installed', description: 'View, sync, or uninstall local skills on this device.' },
      { name: 'Skill matrix', value: 'matrix', description: 'View or edit vault skills across every registered device.' },
      { name: 'Devices', value: 'devices', description: 'View and edit skill assignments on every device.' },
      { name: 'Targets', value: 'targets', description: 'Manage local agent skill folders.' },
      { name: 'Settings', value: 'settings', description: 'Manage vault-wide behavior.' },
      { name: 'Add skill from folder', value: 'add', description: 'Copy a local SKILL.md folder into the vault.' },
      { name: 'Import local agent skills', value: 'import-local', description: 'Import detected Hermes, Codex, or OpenCode skills into the vault.' },
      { name: 'Inspect local targets', value: 'scan', description: 'Report detected skills without changing them.' },
      { name: 'Sync now', value: 'sync', description: 'Pull, link, scan, commit, and push vault changes.' },
      { name: 'Quit', value: 'quit' },
    ];
    const choice = await promptWithEscape(select({
      message: 'SkillSync',
      loop: false,
      pageSize: promptPageSize(menuChoices.length, { min: 8, max: 12 }),
      choices: menuChoices,
    }));
    if (!choice || choice === 'quit') return;
    if (choice === 'skills') await skillsScreen(config);
    if (choice === 'installed') await installedScreen(config);
    if (choice === 'matrix') await matrixScreen(config);
    if (choice === 'devices') await devicesScreen(config);
    if (choice === 'targets') await targetsScreen(config);
    if (choice === 'settings') await settingsScreen(config);
    if (choice === 'add') await runCommand(['add', await input({ message: 'Skill folder path:' })]);
    if (choice === 'import-local') {
      const source = await chooseImportSource();
      if (source) await runCommand(['import', source]);
    }
    if (choice === 'scan') await scanCommand();
    if (choice === 'sync') await runCommand(['sync']);
  }
}

async function skillsScreen(config) {
  const { checkbox, confirm } = await import('@inquirer/prompts');
  const registry = await loadRegistry(config.repoPath);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const names = Object.keys(registry.skills).sort();
  if (!names.length) {
    console.log('\nNo skills in vault yet. Use Add/import first.\n');
    return;
  }
  const localByName = new Map((await localSkillEntries(device, registry, config.repoPath)).map((skill) => [skill.name, skill]));
  const localVaultNames = new Set([...localByName.values()].filter((skill) => skill.inVault).map((skill) => skill.name));
  const selectionChanges = (selectedNames) => skillSelectionChanges({
    skills: names,
    selected: selectedNames,
    installed: localVaultNames,
  });
  const selected = await promptWithEscape(checkbox({
    message: `Install skills on ${device.display_name}`,
    loop: false,
    pageSize: promptPageSize(names.length, { min: 10, max: 32, reservedRows: 5 }),
    instructions: 'Space toggles skills. Enter applies changes. Esc goes back.',
    choices: names.map((name) => {
      const localSkill = localByName.get(name);
      const targetSummary = localSkill ? localSkillTargetSummary(localSkill) : '';
      const state = localSkill?.globalInstalled || localSkill?.managedTargets.length ? 'managed' : 'local';
      const targetLabel = targetSummary ? `  [${state}: ${targetSummary}]` : '';
      return {
        name: `${name}${targetLabel}`,
        short: name,
        value: name,
        checked: localVaultNames.has(name),
      };
    }),
    theme: {
      style: {
        renderSelectedChoices: (choices) => renderSkillSelectionChanges(
          selectionChanges(choices.map((choice) => choice.value)),
        ),
      },
    },
  }));
  if (!selected) return;

  const { toInstall, toUninstall } = selectionChanges(selected);
  if (!toInstall.length && !toUninstall.length) {
    console.log('\nNo install changes.\n');
    return;
  }

  let targets = [];
  if (toInstall.length) {
    targets = await chooseTargets(config);
    if (!targets.length) return;
  }

  const localToRemove = toUninstall.map((name) => localByName.get(name)).filter(Boolean);
  if (localToRemove.some(hasUnmanagedDetectedTargets)) {
    const confirmed = await confirm({
      message: 'Remove selected local detected skill folders from this device?',
      default: false,
    });
    if (!confirmed) return;
  }
  if (toInstall.length) {
    await installSkills({ vaultPath: config.repoPath, deviceId: config.deviceId, skillNames: toInstall, targets });
  }
  const removedNames = [];
  for (const skill of localToRemove) {
    if (await uninstallLocalSkill({ config, device, skill })) removedNames.push(skill.name);
  }
  await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });

  const installedText = toInstall.length ? `Installed ${toInstall.join(', ')} to ${targets.join(', ')}.` : '';
  const removedText = removedNames.length ? `Removed ${removedNames.join(', ')} from this device.` : '';
  const summary = [installedText, removedText].filter(Boolean).join(' ');
  if (summary) console.log(`\n${summary}\n`);
}

async function installedScreen(config) {
  const { checkbox, confirm, select } = await import('@inquirer/prompts');
  await refreshChangedRegistryEntries(config.repoPath);
  const registry = await loadRegistry(config.repoPath);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const localSkills = await localSkillEntries(device, registry, config.repoPath);
  if (!localSkills.length) {
    await promptWithEscape(select({
      message: `Local skills on ${device.display_name}`,
      loop: false,
      pageSize: 1,
      choices: [
        { name: 'No recorded local skills. Run Sync now to refresh device state.', value: 'back' },
      ],
    }));
    return;
  }
  const localByName = new Map(localSkills.map((skill) => [skill.name, skill]));

  const selected = await promptWithEscape(checkbox({
    message: `Local skills on ${device.display_name}`,
    loop: false,
    pageSize: promptPageSize(localSkills.length, { min: 8, max: 28, reservedRows: 5 }),
    instructions: 'Space selects skills. Enter chooses an action. Esc goes back.',
    choices: localSkills.map((skill) => ({
      name: localSkillLabel(skill),
      short: skill.name,
      value: skill.name,
      checked: false,
    })),
  }), []);
  if (!selected.length) return;

  const action = await promptWithEscape(select({
    message: `Manage ${selected.length} selected skill${selected.length === 1 ? '' : 's'}`,
    loop: false,
    pageSize: 3,
    choices: [
      { name: 'Sync selected from vault', value: 'update', description: 'Update skills at their configured install paths.' },
      { name: 'Uninstall from this device', value: 'uninstall', description: 'Remove selected skills from this device only.' },
      { name: 'Back', value: 'back' },
    ],
  }));
  if (!action || action === 'back') return;

  const selectedSkills = selected.map((name) => localByName.get(name)).filter(Boolean);
  if (action === 'update') {
    await updateLocalSkillsFromVault({ config, device, selectedSkills });
    return;
  }

  if (selectedSkills.some(hasUnmanagedDetectedTargets)) {
    console.log('\nLocal-only detected folders are not SkillSync-managed. Removing them deletes those local skill folders from this device only.\n');
  }
  const confirmed = await confirm({
    message: `Uninstall ${selected.join(', ')} from this device?`,
    default: false,
  });
  if (!confirmed) return;

  const removedNames = [];
  for (const skill of selectedSkills) {
    if (await uninstallLocalSkill({ config, device, skill })) removedNames.push(skill.name);
  }
  await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
  if (removedNames.length) console.log(`\nRemoved ${removedNames.join(', ')} from this device.\n`);
}

function hasUnmanagedDetectedTargets(skill) {
  return skill.detectedTargets.some((target) => !target.managed);
}

function isPathInside(childPath, parentPath) {
  const child = path.resolve(childPath);
  const parent = path.resolve(parentPath);
  return child === parent || child.startsWith(parent + path.sep);
}

async function detectedTargetLocation(device, detectedTarget) {
  const targetConfig = device.targets?.[detectedTarget.targetName];
  if (!targetConfig) return { removable: false, reason: 'target is no longer configured' };

  const scanRoot = path.resolve(expandHome(targetConfig.scan_path || targetConfig.path));
  const installRoot = path.resolve(expandHome(targetConfig.path));
  const scannedPath = path.resolve(scanRoot, detectedTarget.path || '.');
  if (!isPathInside(scannedPath, scanRoot)) {
    return { removable: false, reason: 'detected path is outside the scan path' };
  }
  const [canonicalScanRoot, canonicalInstallRoot] = await Promise.all([
    realpath(scanRoot).catch(() => null),
    realpath(installRoot).catch(() => null),
  ]);
  if (!canonicalScanRoot || !canonicalInstallRoot) {
    return { removable: false, reason: 'configured skill folder is unavailable' };
  }
  const physicalPath = path.resolve(canonicalScanRoot, path.relative(scanRoot, scannedPath));
  if (physicalPath === canonicalInstallRoot || !isPathInside(physicalPath, canonicalInstallRoot)) {
    return { removable: false, reason: 'detected path is outside the configured install folder' };
  }
  const absolutePath = path.join(installRoot, path.relative(canonicalInstallRoot, physicalPath));
  return { removable: true, absolutePath, installRoot };
}

async function removableDetectedTargets(device, skill, { onlyInVault = false } = {}) {
  return Promise.all(skill.detectedTargets
    .filter((target) => !target.managed)
    .filter((target) => !onlyInVault || target.inVault)
    .map(async (target) => ({ ...target, ...await detectedTargetLocation(device, target) })));
}

async function inspectRemovableTargetPaths(targets, skillName) {
  const approved = [];
  const skipped = [];
  const seen = new Set();
  for (const target of targets) {
    if (!target.removable) {
      skipped.push(target);
      continue;
    }
    if (seen.has(target.absolutePath)) continue;
    seen.add(target.absolutePath);
    const canonicalRoot = await realpath(target.installRoot).catch(() => null);
    const canonicalTarget = await realpath(target.absolutePath).catch(() => null);
    if (!canonicalRoot
      || !canonicalTarget
      || canonicalTarget === canonicalRoot
      || !isPathInside(canonicalTarget, canonicalRoot)
      || await hasSymlinkBelowRoot(target.absolutePath, target.installRoot)) {
      skipped.push({ ...target, reason: 'path resolves outside the configured install folder or crosses a symlink' });
      continue;
    }
    if (!await exists(path.join(target.absolutePath, 'SKILL.md'))) {
      skipped.push({ ...target, reason: 'SKILL.md was not found' });
      continue;
    }
    if (await readSkillName(target.absolutePath) !== skillName) {
      skipped.push({ ...target, reason: 'the detected skill changed' });
      continue;
    }
    approved.push(target);
  }
  return { approved, skipped };
}

async function requireRemovableDirectory(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.length) await access(directory, constants.W_OK | constants.X_OK);
  for (const entry of entries) {
    if (entry.isDirectory()) await requireRemovableDirectory(path.join(directory, entry.name));
  }
}

async function hasSymlinkBelowRoot(childPath, rootPath) {
  const relative = path.relative(rootPath, childPath);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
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

async function uninstallLocalSkill({ config, device, skill }) {
  const { approved, skipped } = await inspectRemovableTargetPaths(await removableDetectedTargets(device, skill), skill.name);
  for (const target of approved) {
    await access(path.dirname(target.absolutePath), constants.W_OK | constants.X_OK);
    await requireRemovableDirectory(target.absolutePath);
  }
  const { removed } = await uninstallSkillAndPrune({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    skillName: skill.name,
  });
  for (const target of approved) await removePath(target.absolutePath);
  printSkippedLocalPaths(skipped);
  return removed || approved.length > 0 || skill.detectedTargets.some((target) => target.managed);
}

function printSkippedLocalPaths(targets) {
  for (const target of targets) {
    const location = target.absolutePath || `${target.targetName}/${target.path || '.'}`;
    console.log(`Skipped ${location}: ${target.reason}.`);
  }
}

async function updateLocalSkillsFromVault({ config, device, selectedSkills }) {
  const updatable = selectedSkills.filter((skill) => skill.inVault);
  const skipped = selectedSkills.filter((skill) => !skill.inVault).map((skill) => skill.name);
  if (!updatable.length) {
    console.log(`\nNo selected skills are in the vault.${skipped.length ? ` Skipped: ${skipped.join(', ')}.` : ''}\n`);
    return;
  }

  const updates = [];
  const skippedPaths = [];
  for (const skill of updatable) {
    const detected = await removableDetectedTargets(device, skill, { onlyInVault: true });
    const candidates = detected.map((target) => {
      if (!target.removable) return target;
      const destination = path.join(target.installRoot, skill.name);
      if (target.absolutePath === destination) return target;
      return { ...target, removable: false, reason: `vault updates use ${destination}` };
    });
    const { approved, skipped: unavailable } = await inspectRemovableTargetPaths(candidates, skill.name);
    skippedPaths.push(...unavailable);
    const targets = new Set(skill.managedTargets);
    for (const target of skill.detectedTargets) {
      if (target.managed && target.inVault) targets.add(target.targetName);
    }
    for (const target of approved) targets.add(target.targetName);
    if (targets.size) {
      updates.push({ skill, replacements: approved, targets: [...targets].sort() });
    }
  }
  printSkippedLocalPaths(skippedPaths);
  if (!updates.length) {
    console.log(`\nNo selected skills have an updatable local target.${skipped.length ? ` Skipped local-only: ${skipped.join(', ')}.` : ''}\n`);
    return;
  }

  await syncVault({ vaultPath: config.repoPath, pushChanges: false });

  const replacementCount = updates.reduce((count, update) => count + update.replacements.length, 0);
  if (replacementCount) {
    const { confirm } = await import('@inquirer/prompts');
    const confirmed = await confirm({
      message: `Replace ${replacementCount} local detected skill folder${replacementCount === 1 ? '' : 's'} with vault-managed links/copies?`,
      default: false,
    });
    if (!confirmed) return;
  }

  const replaceUnmanagedPaths = [];
  const updatedNames = [];
  for (const { skill, replacements, targets } of updates) {
    const { skipped: unavailable } = await inspectRemovableTargetPaths(replacements, skill.name);
    if (unavailable.length) {
      printSkippedLocalPaths(unavailable);
      continue;
    }
    replaceUnmanagedPaths.push(...replacements.map((target) => target.absolutePath));
    await installSkill({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      skillName: skill.name,
      targets,
    });
    updatedNames.push(skill.name);
  }
  if (!updatedNames.length) return;

  await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: false,
    replaceUnmanagedPaths,
  });
  console.log(`\nUpdated from vault: ${updatedNames.join(', ')}.${skipped.length ? ` Skipped local-only: ${skipped.join(', ')}.` : ''}\n`);
}

async function chooseTargets(config) {
  const { checkbox } = await import('@inquirer/prompts');
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const targetNames = Object.keys(device.targets);
  const choices = [
    { name: 'global: mark installed on this device (no agent projection)', value: 'global', checked: !targetNames.length },
    ...targetNames.map((name) => ({ name, value: name, checked: true })),
  ];
  return promptWithEscape(checkbox({
    message: 'Install where?',
    loop: false,
    pageSize: promptPageSize(choices.length, { min: 6, max: 18 }),
    choices,
    required: true,
    instructions: 'Space toggles destinations. Enter confirms. Esc cancels.',
  }), []);
}

async function devicesScreen(config) {
  const { select } = await import('@inquirer/prompts');
  await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: true,
  });
  const devices = await listDevices(config.repoPath);
  const back = Symbol('back');
  const choices = devices.map((device) => {
    const installed = countManagedSkills(device);
    const detected = countDetectedSkills(device);
    const targets = Object.keys(device.targets || {}).join(', ') || 'no targets';
    return {
      name: `${device.display_name} (${device.device_id})  [${detected} local, ${installed} managed]`,
      value: device.device_id,
      description: `${targets} — ${deviceApplyState(device)}`,
    };
  }).concat([{ name: 'Back', value: back }]);
  const deviceId = await promptWithEscape(select({
    message: 'Devices',
    choices,
    loop: false,
    pageSize: promptPageSize(choices.length, { min: 6, max: 18 }),
  }));
  if (!deviceId || deviceId === back) return;
  await deviceDetailScreen(config, deviceId);
}

async function matrixScreen(config) {
  const { select } = await import('@inquirer/prompts');
  await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: true,
  });
  const registry = await loadRegistry(config.repoPath);
  const devices = await listDevices(config.repoPath);
  console.log(`\n${renderSkillDeviceMatrix({
    skills: Object.keys(registry.skills),
    devices,
    maxWidth: process.stdout.columns || 120,
  })}\n`);
  const action = await promptWithEscape(select({
    message: 'Skill matrix',
    loop: false,
    choices: [
      { name: 'Edit by skill', value: 'edit-matrix', description: 'Check or uncheck this skill across every device, then apply once.' },
      { name: 'Edit a device', value: 'edit', description: 'Toggle skills or edit their destinations.' },
      { name: 'Back', value: 'back' },
    ],
  }));
  if (action === 'edit-matrix') await matrixEditorScreen(config, { syncFirst: false });
  if (action === 'edit') await devicesScreen(config);
}

function assignedSkillNames(device) {
  return new Set([
    ...Object.keys(device.installed || {}),
    ...(device.global_installed || []),
  ]);
}

function deviceTargetChoices(device, selected = []) {
  const selectedTargets = new Set(selected);
  const targetNames = Object.keys(device.targets || {}).sort();
  return [
    {
      name: 'global: device-level assignment without an agent projection',
      value: 'global',
      checked: selectedTargets.has('global'),
    },
    ...targetNames.map((name) => ({
      name: device.targets[name].path
        ? `${name}: ${device.targets[name].path}`
        : name,
      value: name,
      checked: selectedTargets.has(name),
    })),
  ];
}

async function chooseTargetsForDevice(device, selected = null) {
  const { checkbox } = await import('@inquirer/prompts');
  const targetNames = Object.keys(device.targets || {});
  const defaultTargets = targetNames.length ? targetNames : ['global'];
  const choices = deviceTargetChoices(
    device,
    selected ?? defaultTargets,
  );
  return promptWithEscape(checkbox({
    message: `Install where on ${device.display_name}?`,
    loop: false,
    pageSize: promptPageSize(choices.length, { min: 6, max: 18 }),
    choices,
    required: true,
    instructions: 'Space toggles destinations. Enter confirms. Esc cancels.',
  }), []);
}

function matrixDeviceChoice(device, skillName) {
  const state = skillDeviceState(device, skillName);
  const targets = skillAssignmentTargets(device, skillName);
  const stateLabel = state === 'assigned'
    ? `assigned: ${targets.join(', ')}`
    : state === 'detected'
      ? 'detected locally, not managed'
      : 'absent';
  return {
    name: `${device.display_name} (${device.device_id})  ${skillDeviceMarker(device, skillName)} ${stateLabel}`,
    short: device.display_name,
    value: device.device_id,
    checked: state === 'assigned',
  };
}

async function editMatrixSkillDraft({ skillName, draftDevices }) {
  const { checkbox } = await import('@inquirer/prompts');
  const sortedDevices = [...draftDevices].sort((a, b) => a.device_id.localeCompare(b.device_id));
  const selected = await promptWithEscape(checkbox({
    message: `${skillName}: assigned devices`,
    loop: false,
    pageSize: promptPageSize(sortedDevices.length, { min: 6, max: 18 }),
    choices: sortedDevices.map((device) => matrixDeviceChoice(device, skillName)),
    instructions: 'Space toggles devices. Enter stages this row. Esc cancels.',
  }), null);
  if (selected === null) return false;

  const selectedIds = new Set(selected);
  const newlyEnabled = sortedDevices.filter((device) => selectedIds.has(device.device_id)
    && !skillAssignmentTargets(device, skillName).length);
  const destinations = new Map();
  for (const device of newlyEnabled) {
    const targets = await chooseTargetsForDevice(device);
    if (!targets.length) return false;
    destinations.set(device.device_id, targets);
  }

  for (const device of sortedDevices) {
    if (!selectedIds.has(device.device_id)) {
      setDraftSkillAssignmentTargets(device, skillName, []);
    } else if (destinations.has(device.device_id)) {
      setDraftSkillAssignmentTargets(device, skillName, destinations.get(device.device_id));
    }
  }
  return true;
}

function matrixChangeSummary(changes) {
  return changes.map((change) => {
    const before = change.before.length ? change.before.join(', ') : 'off';
    const after = change.after.length ? change.after.join(', ') : 'off';
    return `${change.skillName} on ${change.displayName}: ${before} -> ${after}`;
  });
}

async function applyMatrixDraft({ config, changes }) {
  await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: true,
  });
  const registry = await loadRegistry(config.repoPath);
  const devices = new Map((await listDevices(config.repoPath))
    .map((device) => [device.device_id, device]));
  for (const change of changes) {
    if (!Object.hasOwn(registry.skills, change.skillName)) {
      throw new Error(`${change.skillName} was removed from the vault while the matrix editor was open. Reopen the editor and try again.`);
    }
    const device = devices.get(change.deviceId);
    if (!device) {
      throw new Error(`${change.displayName} was removed while the matrix editor was open. Reopen the editor and try again.`);
    }
    const currentTargets = skillAssignmentTargets(device, change.skillName);
    if (JSON.stringify(currentTargets) !== JSON.stringify(change.before)) {
      throw new Error(`${change.skillName} on ${change.displayName} changed while the matrix editor was open. Reopen the editor to review its current assignments and try again.`);
    }
    for (const target of change.after) {
      if (!isGlobalInstallTarget(target) && !Object.hasOwn(device.targets, target)) {
        throw new Error(`${target} is no longer configured on ${change.displayName}. Reopen the editor and choose its current destinations.`);
      }
    }
  }
  for (const change of changes) {
    if (change.after.length) {
      await setSkillTargets({
        vaultPath: config.repoPath,
        deviceId: change.deviceId,
        skillName: change.skillName,
        targets: change.after,
      });
    } else {
      await uninstallSkillAndPrune({
        vaultPath: config.repoPath,
        deviceId: change.deviceId,
        skillName: change.skillName,
      });
    }
  }
  return syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: false,
  });
}

async function matrixEditorScreen(config, { syncFirst = true } = {}) {
  if (!process.stdin.isTTY) {
    throw new Error('The matrix editor needs an interactive terminal. Run: skillsync matrix --edit');
  }
  const { confirm, select } = await import('@inquirer/prompts');
  if (syncFirst) {
    await syncVault({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      pull: true,
    });
  }
  const registry = await loadRegistry(config.repoPath);
  const names = Object.keys(registry.skills).sort();
  const initialDevices = await listDevices(config.repoPath);
  const draftDevices = structuredClone(initialDevices);
  if (!names.length || !draftDevices.length) {
    console.log('\nNothing to edit yet. Add a skill and register a device first.\n');
    return;
  }

  while (true) {
    const changes = matrixAssignmentChanges(initialDevices, draftDevices);
    console.log(`\n${renderSkillDeviceMatrix({
      skills: names,
      devices: draftDevices,
      maxWidth: process.stdout.columns || 120,
    })}`);
    if (changes.length) {
      console.log(`\nStaged changes:\n- ${matrixChangeSummary(changes).join('\n- ')}`);
    }

    const choices = [
      ...(changes.length ? [{
        name: `Apply ${changes.length} staged change${changes.length === 1 ? '' : 's'}`,
        value: 'apply',
        description: 'Write all staged cells and sync them in one commit.',
      }] : []),
      ...names.map((name) => ({
        name,
        value: `skill:${name}`,
        description: 'Choose which devices should have this skill.',
      })),
      {
        name: changes.length ? 'Discard changes and go back' : 'Back',
        value: 'back',
      },
    ];
    const action = await promptWithEscape(select({
      message: 'Editable skill matrix',
      loop: false,
      pageSize: promptPageSize(choices.length, { min: 10, max: 32 }),
      choices,
    }));
    if (!action || action === 'back') {
      if (!changes.length || await confirm({ message: 'Discard all staged matrix changes?', default: false })) return;
      continue;
    }
    if (action.startsWith('skill:')) {
      await editMatrixSkillDraft({
        skillName: action.slice('skill:'.length),
        draftDevices,
      });
      continue;
    }
    if (action === 'apply') {
      const confirmed = await confirm({
        message: `Write ${changes.length} staged matrix change${changes.length === 1 ? '' : 's'} and sync once?`,
        default: true,
      });
      if (!confirmed) continue;
      const result = await applyMatrixDraft({ config, changes });
      const removedEverywhere = [...new Set(changes
        .filter((change) => !change.after.length)
        .map((change) => change.skillName))]
        .filter((skillName) => !draftDevices.some((device) => skillAssignmentTargets(device, skillName).length));
      console.log('\nMatrix changes saved.');
      if (changes.some((change) => change.deviceId !== config.deviceId)) {
        console.log('Remote device changes will apply automatically on their next sync.');
      }
      if (removedEverywhere.length) {
        const vaultConfig = await loadVaultConfig(config.repoPath);
        console.log(vaultConfig.policies.delete_unassigned_skills
          ? `Once every device reports these skills absent, SkillSync will remove them from the vault: ${removedEverywhere.join(', ')}.`
          : `These skills now have no assignments but remain in the vault because automatic cleanup is off: ${removedEverywhere.join(', ')}.`);
      }
      if (result.prunedSkills?.length) {
        console.log(`Removed unused vault skills: ${result.prunedSkills.join(', ')}.`);
      }
      console.log('');
      return;
    }
  }
}

async function applyDeviceAssignmentChanges({ config, deviceId, toInstall, toUninstall, targets }) {
  if (toInstall.length) {
    await installSkills({
      vaultPath: config.repoPath,
      deviceId,
      skillNames: toInstall,
      targets,
    });
  }
  if (toUninstall.length) {
    await uninstallSkills({
      vaultPath: config.repoPath,
      deviceId,
      skillNames: toUninstall,
    });
  }
  const syncResult = await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: false,
  });
  return syncResult.prunedSkills || [];
}

async function deviceDetailScreen(config, deviceId) {
  const { select } = await import('@inquirer/prompts');
  const device = await requireKnownDevice(config.repoPath, deviceId);
  const action = await promptWithEscape(select({
    message: `${device.display_name} — ${deviceApplyState(device)}`,
    loop: false,
    pageSize: 3,
    choices: [
      { name: 'Toggle installed skills', value: 'skills', description: 'Add or remove vault skills on this device.' },
      { name: 'Edit one skill’s destinations', value: 'destinations', description: 'Choose exact agent targets for one skill.' },
      { name: 'Back', value: 'back' },
    ],
  }));
  if (!action || action === 'back') return;
  if (action === 'skills') await deviceSkillsScreen(config, deviceId);
  if (action === 'destinations') await deviceSkillDestinationsScreen(config, deviceId);
}

async function deviceSkillsScreen(config, deviceId) {
  const { checkbox, confirm } = await import('@inquirer/prompts');
  const registry = await loadRegistry(config.repoPath);
  const device = await requireKnownDevice(config.repoPath, deviceId);
  const names = Object.keys(registry.skills).sort();
  const assigned = assignedSkillNames(device);
  const selected = await promptWithEscape(checkbox({
    message: `Skills assigned to ${device.display_name}`,
    loop: false,
    pageSize: promptPageSize(names.length, { min: 10, max: 32, reservedRows: 5 }),
    instructions: 'Space toggles skills. Enter stages changes. Esc goes back.',
    choices: names.map((name) => {
      const targets = skillAssignmentTargets(device, name);
      return {
        name: `${name}${targets.length ? `  [${targets.join(', ')}]` : ''}`,
        short: name,
        value: name,
        checked: assigned.has(name),
      };
    }),
  }));
  if (!selected) return;
  const selectedNames = new Set(selected);
  const toInstall = names.filter((name) => selectedNames.has(name) && !assigned.has(name));
  const toUninstall = names.filter((name) => !selectedNames.has(name) && assigned.has(name));
  if (!toInstall.length && !toUninstall.length) {
    console.log('\nNo assignment changes.\n');
    return;
  }
  const targets = toInstall.length ? await chooseTargetsForDevice(device) : [];
  if (toInstall.length && !targets.length) return;
  const confirmed = await confirm({
    message: `Apply ${toInstall.length} install and ${toUninstall.length} removal change${toInstall.length + toUninstall.length === 1 ? '' : 's'}?`,
    default: true,
  });
  if (!confirmed) return;
  const pruned = await applyDeviceAssignmentChanges({
    config,
    deviceId,
    toInstall,
    toUninstall,
    targets,
  });
  console.log(`\nUpdated ${device.display_name}.${deviceId === config.deviceId ? '' : ' Changes are queued for its next sync.'}${pruned.length ? ` Deleted from vault: ${pruned.join(', ')}.` : ''}\n`);
}

async function deviceSkillDestinationsScreen(config, deviceId) {
  const { checkbox, select } = await import('@inquirer/prompts');
  const registry = await loadRegistry(config.repoPath);
  const device = await requireKnownDevice(config.repoPath, deviceId);
  const names = Object.keys(registry.skills).sort();
  const skillName = await promptWithEscape(select({
    message: `Choose a skill for ${device.display_name}`,
    loop: false,
    pageSize: promptPageSize(names.length, { min: 10, max: 32 }),
    choices: names.map((name) => {
      const targets = skillAssignmentTargets(device, name);
      return {
        name: `${name}${targets.length ? `  [${targets.join(', ')}]` : '  [off]'}`,
        value: name,
      };
    }),
  }));
  if (!skillName) return;
  const currentTargets = skillAssignmentTargets(device, skillName);
  const targets = await promptWithEscape(checkbox({
    message: `${skillName} destinations on ${device.display_name}`,
    loop: false,
    pageSize: promptPageSize(Object.keys(device.targets || {}).length + 1, { min: 6, max: 18 }),
    choices: deviceTargetChoices(device, currentTargets),
    instructions: 'Space toggles destinations. Enter applies. Clear all to uninstall.',
  }), null);
  if (targets === null) return;
  if (targets.length) {
    await setSkillTargets({
      vaultPath: config.repoPath,
      deviceId,
      skillName,
      targets,
    });
  } else {
    await uninstallSkillAndPrune({
      vaultPath: config.repoPath,
      deviceId,
      skillName,
    });
  }
  const syncResult = await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: false,
  });
  console.log(`\nUpdated ${skillName} on ${device.display_name}.${deviceId === config.deviceId ? '' : ' It will apply on the next sync.'}${syncResult.prunedSkills?.length ? ` Deleted from vault: ${syncResult.prunedSkills.join(', ')}.` : ''}\n`);
}

async function targetsScreen(config) {
  const { confirm, input, select } = await import('@inquirer/prompts');
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const choices = Object.entries(device.targets).map(([name, targetConfig]) => ({
    name: `${name}: ${targetConfig.path} (${targetConfig.mode})${targetConfig.scan_path ? ` scan ${targetConfig.scan_path}` : ''} [auto-adopt ${targetConfig.auto_import ? 'on' : 'off'}]`,
    value: `target:${name}`,
  })).concat([
    { name: 'Add target', value: 'add' },
    { name: 'Back', value: 'back' },
  ]);
  const choice = await promptWithEscape(select({
    message: 'Targets on this device',
    choices,
    loop: false,
    pageSize: promptPageSize(choices.length, { min: 6, max: 18 }),
  }));
  if (!choice || choice === 'back') return;
  if (choice === 'add') {
    const name = await input({ message: 'Target name (codex, claude, opencode, hermes, grok, custom):' });
    const targetPath = await input({ message: 'Target skill directory path:' });
    const scanPath = await input({ message: 'Optional scan path for existing skills:', default: '' });
    const autoAdopt = await confirm({
      message: 'Automatically adopt new local skills created in this target?',
      default: true,
    });
    await runCommand([
      'target',
      'add',
      name,
      targetPath,
      ...(scanPath ? ['--scan-path', scanPath] : []),
      ...(autoAdopt ? [] : ['--no-auto-adopt']),
    ]);
  } else if (choice.startsWith('target:')) {
    const name = choice.slice('target:'.length);
    const targetConfig = device.targets[name];
    const action = await promptWithEscape(select({
      message: `Manage ${name}`,
      loop: false,
      choices: [
        {
          name: `${targetConfig.auto_import ? 'Disable' : 'Enable'} automatic adoption of newly created local skills`,
          value: 'auto-adopt',
        },
        { name: 'Remove target', value: 'remove' },
        { name: 'Back', value: 'back' },
      ],
    }));
    if (action === 'auto-adopt') {
      await runCommand(['target', 'auto-adopt', name, targetConfig.auto_import ? 'off' : 'on']);
    }
    if (action === 'remove'
      && await confirm({ message: `Remove target ${name}?`, default: false })) {
      await runCommand(['target', 'remove', name]);
    }
  }
}

async function settingsScreen(config) {
  const { confirm, select } = await import('@inquirer/prompts');
  const vaultConfig = await loadVaultConfig(config.repoPath);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const enabled = vaultConfig.policies.delete_unassigned_skills;
  const autoAdopt = deviceAutoAdoptState(device);
  const choice = await promptWithEscape(select({
    message: 'Settings',
    loop: false,
    choices: [
      {
        name: `Automatically adopt new local skills on this device: ${autoAdopt}`,
        value: 'toggle-auto-adopt',
        description: 'Applies to every configured target; individual targets can still be changed under Targets.',
      },
      {
        name: `Delete skills unused across every device: ${enabled ? 'on' : 'off'}`,
        value: 'toggle-prune',
        description: 'Full syncs remove skills with no assignments and no detected local copies.',
      },
      {
        name: `Global AGENTS.md profile: ${device.instructions.agents?.profile || 'off'}`,
        value: 'toggle-instructions',
        description: device.instructions.agents?.profile
          ? `Projects this profile to ${(device.instructions.agents.paths || []).join(', ')}.`
          : 'Import or select a named profile for this device.',
      },
      { name: 'Back', value: 'back' },
    ],
  }));
  if (choice === 'toggle-auto-adopt') {
    const next = autoAdopt !== 'on';
    const confirmed = await confirm({
      message: `${next ? 'Enable' : 'Disable'} auto-adoption for every target on this device?`,
      default: true,
    });
    if (!confirmed) return;
    await setDeviceAutoImport({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      enabled: next,
    });
    await syncVault({ vaultPath: config.repoPath, deviceId: config.deviceId, pull: false });
    console.log(`\nAuto-adoption on ${device.display_name}: ${next ? 'on' : 'off'}\n`);
    return;
  }
  if (choice === 'toggle-instructions') {
    await instructionProfileSettingsScreen(config, device);
    return;
  }
  if (choice !== 'toggle-prune') return;
  const next = !enabled;
  const confirmed = await confirm({
    message: `${next ? 'Enable' : 'Disable'} presence-aware cleanup during full sync?`,
    default: false,
  });
  if (!confirmed) return;
  await setVaultPolicy({
    vaultPath: config.repoPath,
    name: 'delete_unassigned_skills',
    enabled: next,
  });
  await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: false,
  });
  console.log(`\ndelete-unassigned-skills: ${next ? 'on' : 'off'}\n`);
}

async function instructionProfileSettingsScreen(config, device) {
  const { confirm, input, select } = await import('@inquirer/prompts');
  const profiles = await listGlobalInstructionProfiles(config.repoPath);
  const agents = device.instructions.agents;
  const unlinkablePaths = agents?.profile && (agents.paths || []).length > 1
    ? await unlinkableGlobalInstructionsPaths(agents.paths)
    : [];
  const choices = profiles.map((profile) => ({
    name: `${profile.id}${agents?.profile === profile.id ? ' (current)' : ''}`,
    value: `use:${profile.id}`,
    description: `Use this profile on ${device.display_name}.`,
  }));
  choices.push({
    name: 'Import this device’s existing instructions',
    value: 'import',
  });
  if (agents?.profile) {
    choices.push(
      { name: 'Fork the current profile', value: 'fork' },
      { name: 'Link another global instructions path', value: 'link' },
    );
    if (unlinkablePaths.length) {
      choices.push({ name: 'Unlink a global instructions path', value: 'unlink' });
    }
    choices.push({ name: 'Disable and leave standalone local copies', value: 'disable' });
  }
  choices.push({ name: 'Back', value: 'back' });
  const choice = await promptWithEscape(select({
    message: 'Global AGENTS.md profiles',
    loop: false,
    choices,
  }), 'back');
  if (!choice || choice === 'back') return;
  if (choice.startsWith('use:')) {
    await runCommand(['instructions', 'use', choice.slice('use:'.length)]);
    return;
  }
  if (choice === 'import') {
    const sourcePath = await input({
      message: 'Existing global instructions path',
      default: agents?.path || DEFAULT_GLOBAL_INSTRUCTIONS_PATH,
    });
    const name = await input({
      message: 'Profile name',
      default: config.deviceId,
    });
    await runCommand(['instructions', 'import', '--name', name, '--from', sourcePath]);
    return;
  }
  if (choice === 'fork') {
    const name = await input({
      message: 'New independent profile name',
      default: `${config.deviceId}-personal`,
    });
    await runCommand(['instructions', 'fork', name]);
    return;
  }
  if (choice === 'link') {
    const hasClaude = await deviceHasClaude();
    const linked = new Set((agents.paths || []).map((candidate) => path.resolve(expandHome(candidate))));
    const opencode = globalInstructionProviderPaths().find(({ provider }) => provider === 'opencode');
    const candidates = [opencode.path];
    if (await commandExists('agent')) candidates.unshift(DEFAULT_CURSOR_RULE_PATH);
    if (hasClaude) candidates.unshift(DEFAULT_CLAUDE_INSTRUCTIONS_PATH);
    const suggestedPath = candidates.find((candidate) => !linked.has(path.resolve(expandHome(candidate))));
    const targetPath = await input({
      message: 'Additional global instructions path',
      default: suggestedPath,
    });
    await runCommand(['instructions', 'link', targetPath]);
    return;
  }
  if (choice === 'unlink') {
    const targetPath = await select({
      message: 'Path to leave as a standalone copy',
      choices: unlinkablePaths.map((candidate) => ({
        name: candidate,
        value: candidate,
      })),
    });
    await runCommand(['instructions', 'unlink', targetPath]);
    return;
  }
  if (choice === 'disable'
    && await confirm({
      message: 'Disable global AGENTS.md sync and leave standalone local copies?',
      default: false,
    })) {
    await runCommand(['instructions', 'disable']);
  }
}

function help() {
  console.log(`SkillSync\n\nUsage:\n  skillsync                 Open TUI\n  skillsync setup [--name skills] [--repo owner/repo|url] [--path path] [--yes]\n  skillsync connect <owner/repo|url> [--path path]\n  skillsync status\n  skillsync list\n  skillsync installed [--device id]\n  skillsync matrix [--edit]\n  skillsync instructions status\n  skillsync instructions profiles\n  skillsync instructions import [--name profile] [--from path] [--to path] [--separate]\n  skillsync instructions use <profile> [--device id] [--path path]\n  skillsync instructions use-device <source-device> [--device target-device] [--path path]\n  skillsync instructions fork [profile]\n  skillsync instructions link <path>\n  skillsync instructions unlink <path>\n  skillsync instructions enable [--profile profile] [--path path] [--from-local|--use-vault]\n  skillsync instructions disable [--device id]\n  skillsync plugins status [--agent codex|claude]\n  skillsync plugins profiles [--agent codex|claude]\n  skillsync plugins show <profile> [--agent codex|claude]\n  skillsync plugins import --name <profile> [--plugin plugin@marketplace] [--auto-adopt|--no-auto-adopt] [--agent codex|claude]\n  skillsync plugins use <profile> [--device id] [--agent codex|claude]\n  skillsync plugins auto-adopt <profile> <on|off> [--agent codex|claude]\n  skillsync plugins remove <plugin@marketplace> [--agent codex|claude]\n  skillsync device list\n  skillsync device show <id>\n  skillsync groups [--summary]\n  skillsync pack list\n  skillsync pack show <pack>\n  skillsync pack install <pack> [--target targets] [--global]\n  skillsync add <skill-folder-or-git-url> [--name name] [--skill name] [--list] [--target targets] [--global] [--no-install] [--conflict skip|use-vault|overwrite-vault|rename]\n  skillsync import <hermes|codex|opencode> [--conflict skip|use-vault|overwrite-vault|rename]\n  skillsync install <skill> [--device id] [--target targets] [--global]\n  skillsync uninstall <skill> [--device id] [--target targets] [--global]\n  skillsync delete <skill> [--yes]\n  skillsync target add <name> <path> [--mode symlink|copy] [--scan-path path] [--no-auto-adopt]\n  skillsync target remove <name>\n  skillsync target auto-adopt <name> <on|off>\n  skillsync auto-adopt [show|on|off]\n  skillsync policy show\n  skillsync policy set delete-unassigned-skills <on|off>\n  skillsync scan [--json]\n  skillsync sync [--dry-run] [--no-pull] [--discard-local-changes]\n  skillsync rollback\n  skillsync check\n  skillsync service install\n  skillsync doctor\n  skillsync daemon\n`);
}
