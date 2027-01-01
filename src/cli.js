#!/usr/bin/env node
import { constants } from 'node:fs';
import { access, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import path from 'node:path';

import { loadConfig, saveConfig, defaultRepoPath } from './core/config.js';
import { releaseVersion } from './core/content-cache.js';
import {
  addSkillWithTargets,
  addTarget,
  applyMatrixAssignments,
  defaultDeviceId,
  inspectTargets,
  hasSymlinkBelowRoot,
  isManagedSkillPath,
  installSkill,
  installSkills,
  initializeLocalPathState,
  listDevices,
  loadLocalDevice,
  localDeviceForReport,
  managedProjections,
  migrateLegacyLocalPathState,
  previewSkillSync,
  quoteListName,
  removeTarget,
  requireLocalPathState,
  rollbackLinks,
  setDeviceAutoImport,
  setGlobalInstructionsProfile,
  setSkillSharing,
  setTargetAutoImport,
  unassignSkills,
  uninstallSkill,
  unmanagedSkillFolders,
  validateRequestedTargets,
} from './core/device.js';
import { checkSkillFolder, checkVault, checkVaultForPush, inspectVault } from './core/check.js';
import {
  ANTIGRAVITY_TARGET_PATHS,
  assignedTargets,
  isGlobalInstallTarget,
  skillAssignmentTargets,
} from './core/device-assignments.js';
import {
  assignedSkillNames,
  matrixAssignmentChanges,
  renderSkillSelectionChanges,
  renderSkillDeviceMatrix,
  setDraftSkillAssignmentTargets,
  skillDeviceMarker,
  skillDeviceState,
  skillSelectionChanges,
} from './core/matrix.js';
import {
  assertSafePathSegment,
  exists,
  expandHome,
  pathInfo,
  readJson,
  readSkillName,
  removePath,
  xdgConfigHome,
} from './core/fs.js';
import {
  assertGitWorktreeRoot, cloneRepo, commandExists, commitAllIfChanged, gh, git, gitLocks, hasRemoteNews, ignoredSkillPaths, isGitRepo,
  push, run, savedConflicts, uncommittedEdits, withGitPathCache, withVaultContentCache,
} from './core/git.js';
import { checkExistingPackOutputs, generateGroups, loadGroupsConfig } from './core/groups.js';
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
  compareSkillToVault,
  deleteSkillFromVault,
  ensureVault,
  loadRegistry,
  loadVaultConfig,
  rebuildRegistry,
  refreshChangedRegistryEntries,
  setVaultPolicy,
  vaultSkillNames,
} from './core/registry.js';
import {
  assignPluginProfile,
  currentPlugins,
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
  pluginProfilePath,
  pluginProfileStatus,
  pluginProvider,
  removePluginFromProfile,
  saveRemovedPlugins,
  savePluginProfile,
  setPluginProfileAutoAdopt,
} from './core/plugins.js';
import { waitForLeases } from './core/lease.js';
import { cloneSkillSource, discoverSkillFolders, importSourceForAgent, isRemoteSkillSource, selectDiscoveredSkills, supportedImportSources } from './core/source.js';
import { bootstrapLaunchAgent, daemonInvocation, renderLaunchAgent, renderSystemdUserService } from './core/service.js';
import { syncVault } from './core/sync.js';
import { readSyncHealth } from './core/sync-health.js';
import { applyFilesystemPlan } from './core/transaction.js';

const args = process.argv.slice(2);

// Rejected command-line or menu input, raised before a command changes anything.
class InputError extends Error {}

// Every command declares its operands and options here. runCommand() validates argv
// against this table before a command can load, sync, or push the vault.
const skillNameArg = segment('Skill name');
const deviceIdArg = segment('Device ID');
const targetNameArg = segment('Target name');
// Options that take several targets separate them with commas.
function newTargetNameArg(value, usage) {
  if (value.includes(',')) throw new InputError(`Target name cannot contain a comma: ${value}. ${usage}`);
  return targetNameArg(value, usage);
}
const targetList = listArgument('targets', 'target', targetNameArg);
const packNameArg = segment('Pack name');
const pluginProfileArg = segment('Plugin profile');
const pluginList = listArgument('plugins', 'plugin', pluginSelectorArg);
const skillList = listArgument('skills', 'skill');
const instructionProfileArg = segment('Instruction profile');
const onOff = oneOf('on', 'off', 'true', 'false');
const deviceOptions = { '--device': deviceIdArg, '-d': deviceIdArg };
const targetOptions = { '--target': targetList, '-t': targetList, '--global': true, '-g': '--global' };
const yesOptions = { '--yes': true, '-y': '--yes' };
const conflictOptions = { '--conflict': oneOf('skip', 'use-vault', 'overwrite-vault', 'rename'), '--as': newSkillNameArg };
const versionSpec = { run: version, usage: 'skillsync --version' };
const instructionsSpec = {
  run: instructionsCommand,
  usage: 'skillsync instructions <status|profiles|import|use|use-device|fork|link|unlink|enable|disable>',
  default: 'status',
  subcommands: {
    status: {},
    profiles: {},
    import: {
      usage: 'skillsync instructions import [--name profile] [--from path] [--to path] [--separate]',
      options: { '--name': instructionProfileArg, '--from': text, '--path': text, '--to': listArgument('to', 'path'), '--separate': true },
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
      operands: [pluginProfileArg],
      options: {
        '--name': pluginProfileArg,
        '--plugin': pluginList,
        '--plugins': pluginList,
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
    show: { usage: 'skillsync pack show <pack>', operands: [packNameArg], endOfOptions: true },
    install: { usage: 'skillsync pack install <pack> [--target targets] [--global]', operands: [packNameArg], options: targetOptions, endOfOptions: true },
  },
};
const targetAutoAdopt = { usage: 'skillsync target auto-adopt <name> <on|off>', operands: [targetNameArg, oneOf('on', 'off')] };
const commands = {
  ui: { run: runUi },
  setup: {
    run: setup,
    usage: 'skillsync setup [--name skills] [--repo owner/repo|url] [--path path] [--yes]',
    options: { '--name': text, '--repo': text, '--path': text, ...yesOptions },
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
    usage: 'skillsync add <skill-folder-or-git-url> [--name name] [--skill name] [--list] [--target targets] [--global] [--no-install] [--conflict skip|use-vault|overwrite-vault|rename] [--as name]',
    operands: [pathArgument],
    options: {
      ...targetOptions,
      ...conflictOptions,
      '--name': newSkillNameArg,
      '--skill': skillList,
      '-s': skillList,
      '--list': true,
      '-l': true,
      '--full-depth': true,
      '--all-targets': true,
      '--no-install': true,
      ...yesOptions,
    },
  },
  import: {
    run: importSkills,
    usage: 'skillsync import <hermes|codex|opencode> [--conflict skip|use-vault|overwrite-vault|rename] [--as name]',
    operands: [text],
    options: { ...conflictOptions, '--name': newSkillNameArg },
  },
  install: {
    run: install,
    usage: 'skillsync install <skill> [--device id] [--target targets] [--global]',
    operands: [skillNameArg],
    endOfOptions: true,
    options: { ...deviceOptions, ...targetOptions },
  },
  uninstall: {
    run: uninstall,
    usage: 'skillsync uninstall <skill> [--device id] [--target targets] [--global]',
    operands: [skillNameArg],
    endOfOptions: true,
    options: { ...deviceOptions, ...targetOptions },
  },
  delete: {
    run: deleteSkill,
    usage: 'skillsync delete <skill> [--yes]',
    operands: [skillNameArg],
    endOfOptions: true,
    options: yesOptions,
  },
  target: {
    run: target,
    usage: 'skillsync target add|remove|auto-adopt ...',
    subcommands: {
      add: {
        usage: 'skillsync target add <name> <path> [--mode symlink|copy] [--scan-path path] [--no-auto-adopt]',
        operands: [newTargetNameArg, pathArgument],
        options: { '--mode': oneOf('symlink', 'copy'), '--scan-path': text, '--no-auto-adopt': true, '--no-auto-import': '--no-auto-adopt' },
      },
      remove: { usage: 'skillsync target remove <name>', operands: [targetNameArg] },
      'auto-adopt': targetAutoAdopt,
      'auto-import': targetAutoAdopt,
    },
  },
  'auto-adopt': { run: autoAdoptCommand, usage: 'skillsync auto-adopt [show|on|off]', optional: [oneOf('show', 'on', 'off', 'true', 'false')] },
  share: {
    run: shareCommand,
    usage: 'skillsync share show|set|off',
    default: 'show',
    subcommands: {
      show: {},
      set: {
        usage: 'skillsync share set --target targets [--exclude skills] [--include-existing] [--dry-run]',
        options: {
          '--target': targetList, '-t': targetList, '--exclude': listArgument('exclude', 'skill', skillNameArg),
          '--include-existing': true, '--dry-run': true,
        },
      },
      off: {},
    },
  },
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
  version: versionSpec,
  '--version': versionSpec,
  '-v': versionSpec,
  help: { run: help },
  '--help': { run: help },
  '-h': { run: help },
};

const LEASE_WAIT_MS = 60_000;
// The service waits to start a sync, but yields to other writers once it holds the sync lock.
waitForLeases({
  waitMs: args[0] === 'daemon' ? 0 : LEASE_WAIT_MS,
  onWait: (label) => console.error(`Waiting for another SkillSync ${label} to finish...`),
});

runCommand(args).catch((error) => {
  console.error(`\nskillsync: ${error.message}`);
  if (process.env.SKILLSYNC_DEBUG) console.error(error.stack);
  process.exit(1);
});

// Validate command-line tokens before dispatch. Menu fields can enter handlers as validated values.
// The menu passes the vault it is showing, since another terminal may have connected a different one.
async function runCommand([command = 'ui', ...rest], menuConfig) {
  if (!Object.hasOwn(commands, command)) throw new InputError(`Unknown command: ${command}. Run: skillsync help`);
  const spec = commands[command];
  // Options alone apply to the default subcommand, as in plugins --agent claude.
  const [subcommand, ...tail] = spec.default && (!rest.length || rest[0].startsWith('-'))
    ? [spec.default, ...rest]
    : rest;
  const subSpec = spec.subcommands && Object.hasOwn(spec.subcommands, subcommand) ? spec.subcommands[subcommand] : null;
  const end = (subSpec ?? spec).endOfOptions ? rest.indexOf('--') : -1;
  const helpTokens = end < 0 ? rest : rest.slice(0, end);
  if (spec.run === help) return help();
  if (helpTokens.includes('--help') || helpTokens.includes('-h')) {
    if (spec.run === runUi) return help();
    return subSpec && rest[0] === subcommand
      ? commandHelp({ [subcommand]: subSpec }, `skillsync ${command}`)
      : commandHelp({ [command]: spec });
  }
  if (spec.subcommands && !subSpec) throw new InputError(`Usage: ${spec.usage}`);
  const name = subSpec ? `skillsync ${command} ${subcommand}` : `skillsync ${command}`;
  const run = () => spec.run({
    subcommand: subSpec ? subcommand : undefined,
    config: menuConfig,
    ...parseArguments(subSpec ?? spec, subSpec ? tail : rest, name),
  });
  // The menu and daemon outlive the checkout paths they start with, so each of their syncs asks Git again.
  return [runUi, daemon].includes(spec.run) ? run() : withGitPathCache(run);
}

function parseArguments(spec, tokens, name) {
  const usage = `Usage: ${spec.usage ?? name}`;
  const { operands = [], optional = [], options = {}, exclusive = [], operandOption } = spec;
  const slots = [...operands, ...optional];
  const args = [];
  const flags = Object.create(null);
  let literal = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!literal && spec.endOfOptions && token === '--') {
      literal = true;
      continue;
    }
    const option = !literal && Object.hasOwn(options, token) ? options[token] : undefined;
    if (option === true || typeof option === 'string') {
      flags[option === true ? token : option] = true;
      continue;
    }
    if (option) {
      const value = tokens[index += 1];
      if (!value?.trim() || value.startsWith('-')) throw new InputError(`Missing value for ${token}. ${usage}`);
      if (typeof option === 'function') {
        // Validate repeated options even though the first scalar value wins.
        const parsed = option(value, usage, token);
        flags[token] ??= parsed;
      } else {
        // Keep the spelling for diagnostics and collect all aliases in order.
        flags[token] = true;
        const { items, list } = option.parse(value, usage, token);
        const selected = flags[option.key] ??= new Set();
        for (const item of items) selected.add(item);
        if (list) {
          const lists = flags.lists ??= {};
          const occurrences = lists[option.key] ??= [];
          occurrences.push(list);
          // Empty entries are ignored for selection, but can occur in names like a,,b.
          if (items.length !== list.length) occurrences.push(items);
        }
      }
      continue;
    }
    const slot = slots[args.length];
    // Path operands may start with a single dash, such as -skills.
    if (!literal && token.startsWith(slot === pathArgument ? '--' : '-')) throw new InputError(`Unknown option ${token}. ${usage}`);
    if (!slot) throw new InputError(`Unexpected argument ${token}. ${usage}`);
    args.push(slot(token, usage));
  }
  if (exclusive.length && exclusive.every((flag) => flags[flag])) {
    throw new InputError(`Choose only one: ${exclusive.join(' or ')}`);
  }
  if (operandOption && flags[operandOption]) {
    if (args.length) throw new InputError(`Give either an argument or ${operandOption}, not both. ${usage}`);
    args.push(flags[operandOption]);
  }
  if (args.length < operands.length) throw new InputError(usage);
  for (const [key, value] of Object.entries(flags)) {
    if (value instanceof Set) flags[key] = [...value];
  }
  return { args, flags };
}

function segment(label) {
  return (value) => {
    try {
      return assertSafePathSegment(value, label);
    } catch (error) {
      throw new InputError(error.message);
    }
  };
}

// Git on macOS commits a decomposed folder name composed, so a new vault name must already be composed.
function newSkillNameArg(value, usage, flag) {
  skillNameArg(value);
  if (value !== value.normalize('NFC')) {
    throw new Error(`${flag} ${value} is in decomposed Unicode, which Git can store under a different spelling on other devices. Pass its composed spelling instead.`);
  }
  return value;
}

function pluginSelectorArg(value, usage) {
  try {
    return normalizePluginSelector(value);
  } catch (error) {
    throw new InputError(`${error.message}. ${usage}`);
  }
}

function oneOf(...values) {
  return (value, usage) => {
    if (values.includes(value)) return value;
    throw new InputError(`Expected ${values.join(', ')}; received ${value}. ${usage}`);
  };
}

function listArgument(key, label, validate) {
  const allowLiteralCommas = ['targets', 'skills', 'exclude'].includes(key);
  return {
    key,
    parse(value, usage, flag) {
      const parts = value.split(allowLiteralCommas ? /(?<!\\),/ : ',').map((item) => item.trim().replaceAll('\\,', ','));
      const items = parts.filter(Boolean);
      if (!items.length) throw new InputError(`Expected at least one ${label} for ${flag}. ${usage}`);
      if (validate) for (const item of items) validate(item, usage);
      return { items, list: allowLiteralCommas && parts.length > 1 ? parts : null };
    },
  };
}

function checkListNames(flags, key, names, option) {
  const lists = flags.lists?.[key];
  if (!lists) return;
  for (const name of names) {
    if (!name.includes(',')) continue;
    const parts = name.split(',').map((part) => part.trim());
    for (const list of lists) {
      if (!list.some((_, start) => parts.every((part, i) => list[start + i] === part))) continue;
      throw new InputError(`Ambiguous ${option} list. Use ${option} ${quoteListName(name)} for one name or repeat ${option} for separate names.`);
    }
  }
}

function text(value, usage) {
  if (!value.trim()) throw new InputError(usage);
  return value;
}

function pathArgument(value, usage) {
  return text(value, usage);
}

async function promptMenu(kind, options, escapeValue = null) {
  const prompts = await import('@inquirer/prompts');
  const promptPromise = prompts[kind]({ loop: false, ...options });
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
  await assertGitWorktreeRoot(config.repoPath);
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
  const existing = await isGitRepo(repoPath);
  if (!existing) {
    console.log(`Cloning ${repo} to ${repoPath}...`);
    await cloneRepo(repo, repoPath);
  }
  await assertGitWorktreeRoot(repoPath);
  if (!existing) return;
  // Git's insteadOf setting can turn the saved URL into a mirror, or a shorthand into the real one.
  const urls = await Promise.all([
    git(['config', '--get', 'remote.origin.url'], repoPath),
    git(['remote', 'get-url', 'origin'], repoPath),
  ]);
  const expected = githubRepoName(repo);
  if (!expected || !urls.some(({ stdout }) => githubRepoName(stdout.trim())?.toLowerCase() === expected.toLowerCase())) {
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
  const sameCheckout = configuredLocation === selectedLocation;
  // Copy markers use the saved spelling, but sync requires the checkout itself to be a directory.
  if (sameCheckout && !(await pathInfo(configuredPath))?.isSymbolicLink()) {
    return { repoPath: configuredPath, deviceId: config.deviceId };
  }
  return {
    repoPath: (await pathInfo(repoPath))?.isSymbolicLink() ? selectedLocation : repoPath,
    deviceId: sameCheckout ? config.deviceId : defaultDeviceId(),
  };
}

async function requireGitHubTools() {
  if (!await commandExists('git')) throw new Error('git is required');
  if (!await commandExists('gh')) throw new Error('gh CLI is required. Install GitHub CLI, run gh auth login, then retry.');
  await gh(['auth', 'status']).catch(() => {
    throw new Error('gh is not authenticated. Run: gh auth login');
  });
}

async function setup({ flags }) {
  await requireGitHubTools();

  const { '--yes': yes = false, '--repo': repoArg, '--name': nameArg, '--path': checkoutPath } = flags;
  const selectedPath = path.resolve(expandHome(checkoutPath ?? defaultRepoPath()));
  const { repoPath, deviceId } = await identityForCheckout(selectedPath);
  let repo = repoArg;
  if (!repo) {
    const { stdout: ownerOut } = await gh(['api', 'user', '--jq', '.login']);
    const owner = ownerOut.trim();
    if (nameArg || yes || !process.stdin.isTTY) {
      repo = await ensureOwnedVaultRepo(owner, nameArg || 'skills');
    } else {
      const { input } = await import('@inquirer/prompts');
      const setupMode = await promptMenu('select', {
        message: 'Which skills vault do you want to use?',
        pageSize: 2,
        choices: [
          { name: 'Use an existing GitHub repo', value: 'existing' },
          { name: `Create or use ${owner}/<name>`, value: 'owned' },
        ],
      });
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
  await syncDevice({ repoPath, deviceId }, { pull: false });

  console.log('\nSkillSync setup complete.');
  console.log(`Vault: ${repoPath}`);
  console.log('Run `skillsync` to open the UI.');
}

async function connect({ args: [repoArg], flags }) {
  await requireGitHubTools();
  const repo = await resolveRepoCloneUrl(repoArg);
  const selectedPath = path.resolve(expandHome(flags['--path'] ?? defaultRepoPath()));
  const { repoPath, deviceId } = await identityForCheckout(selectedPath);
  await mkdir(path.dirname(repoPath), { recursive: true });
  await ensureVaultCheckout(repo, repoPath);
  await ensureVault(repoPath);
  await initializeLocalPathState({ vaultPath: repoPath, deviceId });
  await saveConfig({ version: 1, repo, repoPath, deviceId });
  await rebuildRegistry(repoPath);
  if (!await hasRemoteBranch(repoPath)) await commitInitialVault(repoPath);
  console.log(`Connected ${repoPath} to ${repo}`);
}

async function detectedAntigravityTargetPath() {
  for (const candidatePath of ANTIGRAVITY_TARGET_PATHS) {
    const expanded = expandHome(candidatePath);
    if (await exists(expanded) || await exists(path.dirname(expanded))) return candidatePath;
  }
  return null;
}

async function maybeAddDetectedTargets(repoPath, deviceId, yes) {
  const device = await loadLocalDevice(repoPath, deviceId);
  const antigravityPath = await detectedAntigravityTargetPath();
  const candidates = [
    { name: 'hermes', path: '~/.hermes/skills/personal', scanPath: '~/.hermes/skills' },
    { name: 'claude', path: '~/.claude/skills' },
    { name: 'codex', path: importSourceForAgent('codex').root },
    { name: 'opencode', path: importSourceForAgent('opencode').root },
    { name: 'grok', path: '~/agent-data/workflows' },
    ...(antigravityPath ? [{ name: 'antigravity', path: antigravityPath }] : []),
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
    });
  }
}

// Sync pulls before it pushes, which fails until someone publishes a first branch.
async function hasRemoteBranch(repoPath) {
  const { stdout: fetched } = await git(['for-each-ref', '--count=1', 'refs/remotes/origin'], repoPath);
  if (fetched) return true;
  const { stdout } = await git(['ls-remote', '--heads', 'origin'], repoPath);
  return Boolean(stdout);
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
  await push(repoPath, { initial: true });
}

async function status() {
  const config = await configured();
  const names = await vaultSkillNames(config.repoPath);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const detectedCount = countDetectedSkills(device);
  console.log(`Vault: ${config.repoPath}`);
  console.log(`Device: ${device.display_name} (${device.device_id})`);
  console.log(`Available skills: ${names.length}`);
  console.log(`Installed here: ${detectedCount} local detected, ${assignedSkillNames(device).size} SkillSync-managed`);
  console.log(`Targets: ${Object.keys(device.targets).join(', ') || 'none'}`);
  if (device.sharing) printSharing(device.sharing);
  printSyncHealth(await readSyncHealth(config.repoPath));
  for (const conflict of await savedConflicts(config.repoPath)) console.warn(conflictWarning(conflict));
}

function elapsed(since) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 60_000));
  const [count, unit] = minutes < 60 ? [minutes, 'minute']
    : minutes < 48 * 60 ? [Math.floor(minutes / 60), 'hour']
      : [Math.floor(minutes / (24 * 60)), 'day'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

function syncFailure(health) {
  return `failing for ${elapsed(health.failing_since)}: ${health.error}`;
}

function printSyncHealth(health) {
  console.log(`Last sync: ${health?.synced_at ? `${elapsed(health.synced_at)} ago` : 'none recorded on this device'}`);
  if (health?.failing_since) console.warn(`Sync is ${syncFailure(health)}`);
  for (const reason of health?.blocked_paths || []) console.warn(`Skipped by the last sync: ${reason}`);
}

function countDetectedSkills(device) {
  return Object.values(device.detected).reduce((count, skills) => count + skills.length, 0);
}

async function listSkills() {
  const config = await configured();
  const names = (await vaultSkillNames(config.repoPath)).sort();
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  if (!names.length) {
    console.log('No skills in vault yet. Add one with: skillsync add <skill-folder>');
    return;
  }
  const localByName = localSkillsByName(device, new Set(names), { sortPaths: false });
  const lines = names.map((name) => {
    const label = localTargetLabel(localByName.get(name));
    return `${label ? '✓' : '○'} ${name}${label}`;
  });
  console.log(lines.join('\n'));
}

function localSkillsByName(device, available, { sortPaths = true } = {}) {
  const byName = new Map();
  const globalSkills = new Set(device.global_installed);
  function entryFor(name) {
    if (!byName.has(name)) {
      const targets = assignedTargets(device, name);
      byName.set(name, {
        name,
        managedTargets: globalSkills.has(name) ? ['global', ...targets] : targets,
        detectedTargets: [],
        inVault: available.has(name),
      });
    }
    return byName.get(name);
  }
  for (const name of assignedSkillNames(device)) entryFor(name);

  for (const [targetName, skills] of Object.entries(device.detected)) {
    for (const skill of skills) {
      // Vendor skills belong to their plugin or Claude account sync; never offer to manage or remove them.
      if (skill.vendor) continue;
      const entry = entryFor(skill.name);
      entry.detectedTargets.push({
        targetName,
        path: skill.path,
        inVault: entry.inVault,
      });
    }
  }
  if (!sortPaths) return byName;
  for (const entry of byName.values()) {
    entry.detectedTargets.sort((a, b) => compareLabels(a.targetName, b.targetName)
      || compareLabels(a.path ?? '', b.path ?? ''));
  }
  return byName;
}

function sortedLocalSkills(byName) {
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Locale sorting can tie distinct names, such as NFC and NFD spellings of the same label.
function compareLabels(left, right) {
  if (left === right) return 0;
  return left.localeCompare(right) || (left < right ? -1 : 1);
}

function localSkillLabel(skill) {
  const localTargets = [...new Set(skill.detectedTargets.map((target) => {
    if (!target.path || target.path === skill.name) return target.targetName;
    return `${target.targetName}/${target.path}`;
  }))];
  const parts = [];
  if (skill.managedTargets.length) parts.push(`managed: ${skill.managedTargets.join(', ')}`);
  if (localTargets.length) parts.push(`local: ${localTargets.join(', ')}`);
  parts.push(skill.inVault ? 'in vault' : 'local only');
  return `${skill.name}  [${parts.join(' | ')}]`;
}

function localTargetLabel(skill) {
  if (!skill) return '';
  const managed = new Set(skill.managedTargets);
  const local = new Set();
  for (const { targetName } of skill.detectedTargets) {
    if (!managed.has(targetName)) local.add(targetName);
  }
  const parts = [];
  if (managed.size) parts.push(`managed: ${[...managed].sort().join(', ')}`);
  if (local.size) parts.push(`local: ${[...local].sort().join(', ')}`);
  return `  [${parts.join(' | ')}]`;
}

async function groupsCommand({ flags }) {
  const config = await configured();
  await loadGroupsConfig(config.repoPath);
  await checkExistingPackOutputs(config.repoPath);
  await syncDevice(config);
  await refreshChangedRegistryEntries(config.repoPath);
  const result = await generateGroups({ vaultPath: config.repoPath, write: true });
  await checkVault(config.repoPath);
  await commitAllIfChanged(config.repoPath, 'docs: update skill groups');
  const { head } = await checkVaultForPush(config.repoPath);
  await push(config.repoPath, { commit: head });
  console.log(`Generated skill groups for ${result.skillCount} skills across ${result.packCount} packs.`);
  console.log(`Files: ${result.files.join(', ')}`);
  if (flags['--summary']) {
    console.log(`Sources: ${Object.entries(result.sourceCounts).map(([source, count]) => `${source}=${count}`).join(', ')}`);
  }
}

async function readPack(packPath) {
  const pack = await readJson(packPath);
  if (!Array.isArray(pack?.skills)) throw new Error(`Invalid pack manifest: ${packPath}`);
  try {
    assertSafePathSegment(pack.name, 'Pack name');
  } catch (error) {
    throw new Error(`Invalid pack manifest: ${packPath}. ${error.message}`, { cause: error });
  }
  return pack;
}

function samePackEntry(entry, other) {
  return Boolean(entry?.ino) && entry.ino === other?.ino && entry.dev === other.dev;
}

async function packAliasEntry(packPath, name) {
  const directory = path.dirname(packPath);
  const namedPath = path.join(directory, `${name}.json`);
  const [entry, named] = await Promise.all([
    pathInfo(packPath, { bigint: true }),
    pathInfo(namedPath, { bigint: true }),
  ]);
  if (!samePackEntry(entry, named)) return null;
  if (entry.nlink === 1n) return entry;

  // Hard links elsewhere are harmless if there is just one directory entry in packs.
  let found = false;
  for (const file of await readdir(directory)) {
    const info = await pathInfo(path.join(directory, file), { bigint: true });
    if (!samePackEntry(entry, info)) continue;
    if (found) return null;
    found = true;
  }
  return found ? entry : null;
}

async function loadPack(config, packName) {
  assertSafePathSegment(packName, 'Pack name');
  const packsDir = path.join(config.repoPath, 'packs');
  const packPath = path.join(packsDir, `${packName}.json`);
  if (!await exists(packPath)) {
    throw new Error(`Pack not found: ${packName}. Run: skillsync groups`);
  }
  const pack = await readPack(packPath);
  if (pack.name === packName) return pack;

  const alias = await packAliasEntry(packPath, pack.name);
  if (!alias) {
    throw new Error(`Pack name mismatch: ${packPath} declares ${JSON.stringify(pack.name)}, requested ${JSON.stringify(packName)}. Run: skillsync groups`);
  }
  const { packs } = await loadGroupsConfig(config.repoPath);
  for (const name of Object.keys(packs || {})) {
    if (name === pack.name) continue;
    const entry = await pathInfo(path.join(packsDir, `${name}.json`), { bigint: true });
    if (samePackEntry(alias, entry)) {
      throw new Error(`Ambiguous pack name ${JSON.stringify(packName)}: ${JSON.stringify(name)} and ${JSON.stringify(pack.name)} select the same file.`);
    }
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

async function packCommand({ subcommand, args: [packName], flags }) {
  const config = await configured({ initialize: subcommand !== 'list' });
  if (subcommand === 'list') {
    const packs = await listPacks(config);
    for (const file of packs) {
      const packPath = path.join(config.repoPath, 'packs', file);
      const pack = await readPack(packPath);
      if (file !== `${pack.name}.json` && !await packAliasEntry(packPath, pack.name)) {
        console.warn(`Skipping pack name mismatch: ${packPath} declares ${JSON.stringify(pack.name)}.`);
        continue;
      }
      console.log(`${pack.name}\t${pack.skills.length} skills\t${pack.title || ''}`);
    }
    return;
  }
  if (subcommand === 'show') {
    const pack = await loadPack(config, packName);
    console.log(`${pack.title || pack.name} (${pack.skills.length} skills)`);
    if (pack.description) console.log(pack.description);
    for (const skill of pack.skills) console.log(`- ${skill}`);
    return;
  }
  if (subcommand === 'install') {
    await pullBeforeEdit(config, config.deviceId, () => exists(path.join(config.repoPath, 'packs', `${packName}.json`)));
    const device = flags.lists?.targets ? await loadLocalDevice(config.repoPath, config.deviceId) : null;
    const targets = selectedTargets(flags, device);
    const pack = await loadPack(config, packName);
    if (!pack.skills.length) {
      if (targets) validateRequestedTargets(device ?? await loadLocalDevice(config.repoPath, config.deviceId), targets);
      console.log(`Pack ${pack.name} has no skills.`);
      return;
    }
    await installSkills({ vaultPath: config.repoPath, deviceId: config.deviceId, skillNames: pack.skills, targets });
    await publishLocalChanges(config, pack.skills);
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
  if (projection.status === 'wrong-mode') return `${prefix} (run skillsync sync to switch to ${projection.mode} mode)`;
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

async function requireKnownDevice(vaultPath, deviceId, { forDisplay = false } = {}) {
  // Edits still check the whole inventory before making changes.
  const devices = await listDevices(vaultPath, forDisplay ? { only: deviceId } : undefined);
  const device = devices.find((candidate) => candidate.device_id === deviceId);
  if (!device) throw new Error(`Unknown device: ${deviceId}`);
  return device;
}

function requestedDeviceId(config, flags) {
  return flags['--device'] ?? flags['-d'] ?? config.deviceId;
}

// Pulls without publishing, so an edit that then fails validation pushes nothing.
// An edit to this device only needs it when another device may have just published what it names.
async function pullBeforeEdit(config, deviceId, isHere = () => true) {
  const local = deviceId === config.deviceId;
  if (local && await isHere()) return;
  await syncVault({
    vaultPath: config.repoPath,
    pull: true,
    pushChanges: false,
  }).catch((error) => {
    if (!local) throw error;
    // The edit then reports what is missing.
    console.warn(`Could not check for changes from other devices: ${error.message}`);
  });
}

/** Syncs around paths it must not touch. Only a blocked path of a skill in `requiredSkills` stops the command. */
async function syncDevice({ repoPath: vaultPath, deviceId }, options) {
  const result = await syncVault({ vaultPath, deviceId, skipBlockedPaths: true, ...options });
  printConflicts(result);
  printBlockedPaths(result.blockedPaths);
  return result;
}

function publishLocalChanges(config, requiredSkills = [], options = {}) {
  return syncDevice(config, { pull: false, requiredSkills, ...options });
}

function deviceApplyState(device) {
  if (device.blocked) return `pending generation ${device.desired_generation} (blocked)`;
  return device.applied_generation === device.desired_generation
    ? `applied generation ${device.applied_generation}`
    : `pending generation ${device.desired_generation} (applied ${device.applied_generation})`;
}

async function installedCommand({ flags }) {
  const config = await configured();
  const deviceId = requestedDeviceId(config, flags);
  const known = await requireKnownDevice(config.repoPath, deviceId, { forDisplay: true });
  const isLocalDevice = deviceId === config.deviceId;
  const device = isLocalDevice ? await localDeviceForReport(config.repoPath, known) : known;
  const available = new Set(await vaultSkillNames(config.repoPath));
  const localByName = localSkillsByName(device, available);
  const projectionsBySkill = isLocalDevice
    ? projectionDetailsBySkill(await managedProjections({ vaultPath: config.repoPath, device, available }))
    : new Map();
  if (!localByName.size) {
    console.log(`No skills are recorded for ${device.display_name}.`);
    return;
  }
  console.log(`${isLocalDevice ? 'Local' : 'Configured'} skills on ${device.display_name} (${deviceApplyState(device)}):`);
  for (const skill of sortedLocalSkills(localByName)) {
    console.log(`- ${localSkillLabel(skill)}`);
    for (const projection of projectionsBySkill.get(skill.name) || []) {
      console.log(`  -> ${projectionDetailLabel(projection)}`);
    }
  }
}

function printPluginIssues(state, { lastReport = false } = {}) {
  const when = lastReport ? ' at last report' : '';
  if (state?.missing?.length) console.log(`  missing${when}: ${state.missing.join(', ')}`);
  if (state?.disabled?.length) console.log(`  disabled${when}: ${state.disabled.join(', ')}`);
  for (const [selector, reason] of state?.failures || []) {
    console.log(`  failed${lastReport ? ' at last sync' : ''}: ${selector} (${reason})`);
  }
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

async function pluginsCommand({ subcommand, args: [operand, value], flags }) {
  const { '--agent': agent = 'codex', '--auto-adopt': adopt, '--no-auto-adopt': noAdopt, plugins: requested = [] } = flags;
  const { label, ui, uninstall } = pluginProvider(agent);

  if (subcommand === 'import' && !requested.length && !adopt && !process.stdin.isTTY) {
    throw new Error('Non-interactive plugin import requires --plugin plugin@marketplace');
  }
  const config = await configured();
  const { repoPath: vaultPath, deviceId } = config;
  const pluginOptions = { vaultPath, agent };
  if (subcommand === 'profiles') {
    const [assignments, states] = await Promise.all([
      listPluginAssignments(vaultPath, agent),
      listPluginStates(vaultPath, agent),
    ]);
    const profiles = await effectivePluginProfiles(vaultPath, agent, { assignments, states });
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
    const name = operand;
    const [storedProfile, assignments, states, removed] = await Promise.all([
      loadPluginProfile(vaultPath, name, agent),
      listPluginAssignments(vaultPath, agent),
      listPluginStates(vaultPath, agent),
      loadRemovedPlugins(vaultPath, name, agent),
    ]);
    const profile = effectivePluginProfile(storedProfile, { assignments, states, removed });
    const marketplaceSources = new Map(Object.entries(profile.marketplaces || {}));
    console.log(`${profile.name} (${profile.plugins.length} plugins; auto-adopt ${profile.auto_adopt ? 'on' : 'off'})`);
    for (const selector of profile.plugins) {
      const source = marketplaceSources.get(selector.slice(selector.lastIndexOf('@') + 1));
      if (source === null) console.log(`- ${selector} (unsupported marketplace source)`);
      else console.log(source ? `- ${selector} (from ${source})` : `- ${selector}`);
    }
    if (removed.length) console.log(`removed: ${removed.join(', ')}`);
    return;
  }

  if (subcommand === 'import') {
    const name = operand;
    const inspection = await inspectPlugins({ agent });
    if (!inspection.available) throw new Error(inspection.error);
    const importable = importablePluginSelectors(inspection.installed, agent);
    if (!importable.length) {
      throw new Error(`No enabled, user-managed ${label} plugins are installed on this device`);
    }
    let selected = requested;
    if (!selected.length && adopt) selected = importable;
    if (!selected.length) {
      selected = await promptMenu('checkbox', {
        message: `Which ${label} plugins should this profile manage?`,
        loop: true,
        choices: importable.map((selector) => ({ name: selector, value: selector })),
      }, []);
    }
    if (!selected.length) return;
    const unknown = selected.filter((selector) => !importable.includes(selector));
    if (unknown.length) {
      throw new Error(`Plugins are not enabled user-managed installs on this device: ${unknown.join(', ')}`);
    }
    await syncVault({ vaultPath, pushChanges: false });
    const existing = await loadPluginProfile(vaultPath, name, agent).catch((error) => {
      if (error.message === `Plugin profile not found: ${name}`) return null;
      throw error;
    });
    const profile = await savePluginProfile({
      ...pluginOptions,
      name,
      plugins: selected,
      marketplaces: inspection.marketplaces,
      autoAdopt: !noAdopt && (adopt || existing?.auto_adopt),
    });
    const removed = await loadRemovedPlugins(vaultPath, profile.name, agent);
    const stillRemoved = removed.filter((selector) => !profile.plugins.includes(selector));
    await saveRemovedPlugins({ ...pluginOptions, profile: profile.name, plugins: stillRemoved });
    await assignPluginProfile({ ...pluginOptions, deviceId, profile: profile.name });
    await publishLocalChanges(config, [], { relistPlugins: true });
    console.log(`Imported ${profile.plugins.length} ${label} plugins into ${profile.name}, assigned it to ${deviceId}, and set auto-adopt ${profile.auto_adopt ? 'on' : 'off'}.`);
    return;
  }

  if (subcommand === 'use') {
    const profile = operand;
    const targetDeviceId = requestedDeviceId(config, flags);
    await pullBeforeEdit(config, targetDeviceId, () => exists(pluginProfilePath(vaultPath, profile, agent)));
    await requireKnownDevice(vaultPath, targetDeviceId);
    await assignPluginProfile({ ...pluginOptions, deviceId: targetDeviceId, profile });
    const synced = await publishLocalChanges(config, [], { retryFailedPlugins: true, relistPlugins: true });
    const plugins = agent === 'claude' ? synced.claudePlugins : synced.plugins;
    if (targetDeviceId === deviceId) {
      if (plugins?.available && plugins.applied_profile === profile) {
        console.log(`Applied ${label} plugin profile ${profile} on ${targetDeviceId}. Start a new ${label} session to load its plugins.`);
        printPluginIssues({ errors: plugins.errors });
        return;
      }
      console.log(`${label} plugin profile ${profile} is pending on ${targetDeviceId}.`);
      printPluginIssues(plugins);
      console.log(`Install or enable required plugins in ${ui}, resolve any errors above, then run skillsync sync.`);
      return;
    }
    console.log(`Assigned ${label} plugin profile ${profile} to ${targetDeviceId}; it will apply on that device's next sync.`);
    return;
  }

  if (subcommand === 'auto-adopt') {
    const name = operand;
    const enabled = parseOnOff(value);
    await syncVault({ vaultPath, pushChanges: false });
    await setPluginProfileAutoAdopt({ ...pluginOptions, name, enabled });
    await publishLocalChanges(config);
    console.log(`Plugin auto-adoption for ${name}: ${enabled ? 'on' : 'off'}`);
    return;
  }

  if (subcommand === 'remove') {
    const selector = operand;
    await syncVault({ vaultPath, pushChanges: false });
    const removed = await removePluginFromProfile({ ...pluginOptions, deviceId, selector });
    await publishLocalChanges(config);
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
    listPluginAssignments(vaultPath, agent),
    listPluginStates(vaultPath, agent, warnings),
    listDevices(vaultPath),
    currentPlugins({ vaultPath, agent }),
    loadLocalPluginState(vaultPath, agent),
  ]);
  const profiles = await effectivePluginProfiles(vaultPath, agent, {
    assignments,
    states,
    deviceId,
    installed: localInspection.available ? localInspection.installed : null,
    marketplaces: localInspection.marketplaces,
    warnings,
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
    const local = device.device_id === deviceId;
    const live = local && localInspection.available;
    const report = stateByDevice.get(device.device_id);
    const state = live
      ? { profile: assignment?.profile, ...pluginProfileStatus(profile, localInspection) }
      : report;
    const installed = live ? localInspection.installed : report?.installed;
    const hash = profile ? pluginProfileHash(profile) : null;
    const currentProfile = profile && state?.profile === profile.name && state.profile_hash === hash;
    const applied = currentProfile && state.applied_profile === profile.name && state.applied_profile_hash === hash
      && !state.missing.length && !state.disabled.length;
    const unavailable = local && !live;
    const status = unavailable ? 'inspection unavailable'
      : assignment ? applied ? 'applied' : 'pending' : 'observed only';
    const inventory = installed
      ? `${installed.length} installed${unavailable ? ' at last report' : ''}`
      : 'no inventory report';
    console.log(`- ${device.device_id}: ${assignment?.profile || 'unmanaged'} (${status}; ${inventory})`);
    if (currentProfile) {
      const failures = local ? Object.entries(localState.failed)
        .filter(([selector, failure]) => failure?.profile_hash === hash && state.missing.includes(selector))
        .map(([selector, failure]) => [selector, failure.reason]) : [];
      printPluginIssues({ missing: state.missing, disabled: state.disabled, failures }, { lastReport: unavailable });
    }
    if (local) {
      const errors = new Set([
        ...(localInspection.error ? [localInspection.error] : []),
        ...(localInspection.warnings || []), ...localState.update_errors, ...warnings,
      ]);
      for (const error of errors) console.log(`  error: ${error}`);
      for (const warning of localState.warnings) {
        if (!errors.has(warning)) console.log(`  last sync: ${warning}`);
      }
    }
    const auth = (installed || [])
      .filter((plugin) => profile?.plugins.includes(plugin.selector) && plugin.auth_policy)
      .map((plugin) => `${plugin.selector} (${plugin.auth_policy})`);
    if (auth.length) console.log(`  authentication may be required: ${auth.join(', ')}`);
  }
}

async function matrixCommand({ flags }) {
  const config = await configured();
  if (flags['--edit']) return matrixEditorScreen(config);
  console.log(await currentSkillMatrix(config));
}

async function currentSkillMatrix(config) {
  await syncDevice(config);
  const registry = await loadRegistry(config.repoPath);
  const devices = await listDevices(config.repoPath);
  return renderSkillDeviceMatrix({
    skills: Object.keys(registry.skills),
    devices,
    maxWidth: process.stdout.columns || 120,
  });
}

async function instructionsCommand({ subcommand, args: [operand] = [], flags = {}, config: menuConfig }) {
  const config = menuConfig ?? await loadConfig();
  const { repoPath: vaultPath, deviceId } = config;
  const targetDeviceId = flags['--device'] ?? deviceId;
  if ((subcommand === 'use' || subcommand === 'use-device') && targetDeviceId !== deviceId && flags['--path']) {
    throw new Error('--path applies only to the current device. Set it on the destination device.');
  }
  await configured({ config });
  const local = { vaultPath, deviceId };
  const report = subcommand === 'status' || subcommand === 'profiles';
  // Changing commands publish only after they succeed.
  await syncInstructionChanges(config, { pull: true, apply: report, pushChanges: report });

  if (report) {
    const [profiles, reportedDevices, localDevice] = await Promise.all([
      listGlobalInstructionProfiles(vaultPath),
      listDevices(vaultPath),
      loadLocalDevice(vaultPath, deviceId),
    ]);
    const devices = reportedDevices.map((device) => (
      device.device_id === deviceId ? localDevice : device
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
      if (device.device_id === deviceId && agents.profile === agents.applied_profile) {
        const inspections = await Promise.all((agents.paths || []).map((targetPath) => (
          inspectGlobalInstructions({
            vaultPath,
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
    const currentDevice = devices.find((device) => device.device_id === deviceId);
    const includeClaude = currentDevice
      ? await deviceHasClaude()
      : false;
    const discovered = await discoverGlobalInstructions({
      vaultPath,
      configuredPaths: currentDevice?.instructions.agents?.paths || [],
      providerPaths: globalInstructionProviderPaths(process.env, { includeClaude }),
    });
    console.log(`Global files on ${deviceId}:`);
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
    const { instructions: { agents } } = await loadLocalDevice(vaultPath, deviceId);
    const explicitSource = flags['--from'] ?? flags['--path'];
    const sourcePath = explicitSource ?? (agents?.path || DEFAULT_GLOBAL_INSTRUCTIONS_PATH);
    const previousPaths = explicitSource ? [] : agents?.paths ?? [];
    const targetPaths = flags.to?.length ? flags.to : previousPaths;
    const result = await importGlobalInstructionsProfile({
      ...local,
      profile: flags['--name'] ?? deviceId,
      sourcePath,
      targetPaths: targetPaths.length ? targetPaths : [sourcePath],
      separate: flags['--separate'],
    });
    await syncReportingBackups(config, result.backups);
    console.log(result.deduplicated
      ? `Matched existing profile: ${result.profile}`
      : `Imported global instructions profile: ${result.profile}`);
    printInstructionBackups(result.backups);
    return;
  }
  if (subcommand === 'use' || subcommand === 'use-device') {
    let profile = operand;
    if (subcommand === 'use-device') {
      const sourceDeviceId = operand;
      const sourceDevice = await requireKnownDevice(vaultPath, sourceDeviceId);
      profile = sourceDevice.instructions.agents?.profile;
      if (!profile) throw new Error(`${sourceDeviceId} is not using a global instructions profile`);
    }
    await requireKnownDevice(vaultPath, targetDeviceId);
    if (targetDeviceId === deviceId) {
      const targetPath = flags['--path'];
      const result = await selectGlobalInstructionsProfile({
        ...local,
        profile,
        targetPaths: targetPath ? [targetPath] : undefined,
      });
      printInstructionBackups(result.backups);
    } else {
      await assignGlobalInstructionsProfile({ vaultPath, deviceId: targetDeviceId, profile });
    }
    await syncInstructionChanges(config);
    console.log(`Assigned ${targetDeviceId} to global instructions profile ${profile}.`);
    return;
  }
  if (subcommand === 'fork') {
    const result = await forkGlobalInstructionsProfile({ ...local, profile: operand || deviceId });
    await syncInstructionChanges(config);
    console.log(`Forked global instructions into profile ${result.profile}.`);
    return;
  }
  if (subcommand === 'link') {
    const targetPath = operand;
    const result = await addGlobalInstructionsPath({ ...local, targetPath });
    await syncReportingBackups(config, result.backups);
    printInstructionBackups(result.backups);
    console.log(`Linked ${targetPath} to profile ${result.profile}.`);
    return;
  }
  if (subcommand === 'unlink') {
    const result = await removeGlobalInstructionsPath({ ...local, targetPath: operand });
    await syncInstructionChanges(config);
    console.log(result.detached
      ? `Unlinked ${result.destination}; a standalone local copy remains.`
      : `Unlinked ${result.destination} from this device's configuration.`);
    return;
  }
  if (subcommand === 'enable') {
    const targetPath = flags['--path'] ?? DEFAULT_GLOBAL_INSTRUCTIONS_PATH;
    const fromLocal = flags['--from-local'];
    const useVault = flags['--use-vault'];
    const profiles = await listGlobalInstructionProfiles(vaultPath);
    let strategy = fromLocal
      ? 'from-local'
      : useVault
        ? 'use-vault'
        : !profiles.length
          ? 'from-local'
          : undefined;
    let profile = flags['--profile'] ?? (strategy === 'from-local' ? deviceId : 'shared');
    const inspected = await inspectGlobalInstructions({ vaultPath, profile, targetPath });
    if (!fromLocal
      && !useVault
      && inspected.canonicalExists
      && inspected.destinationExists
      && !inspected.destinationOwned
      && !inspected.sameContents
      && process.stdin.isTTY) {
      const cursorRule = isCursorRulePath(targetPath);
      strategy = await promptMenu('select', {
        message: cursorRule
          ? 'Your local Cursor rule differs from the selected profile. Use the profile?'
          : 'Your local and vault AGENTS.md files differ. Which should become canonical?',
        choices: [
          ...(cursorRule ? [] : [{ name: 'Use this device’s local AGENTS.md', value: 'from-local' }]),
          {
            name: cursorRule ? 'Use the profile and preserve a local backup' : 'Use the vault AGENTS.md on this device',
            value: 'use-vault',
          },
          { name: 'Cancel', value: 'cancel' },
        ],
      }, 'cancel');
      if (strategy === 'cancel') return;
      if (strategy === 'from-local' && !flags['--profile']) {
        profile = deviceId;
      }
    }
    const result = await enableGlobalInstructions({ ...local, targetPath, strategy, profile });
    await syncReportingBackups(config, result.backups);
    console.log(`Global AGENTS.md profile enabled: ${result.profile}`);
    console.log(`Local path: ${result.destination}`);
    console.log(`Profile file: ${result.source}`);
    printInstructionBackups(result.backups);
    return;
  }
  if (subcommand === 'disable') {
    const targetDevice = await requireKnownDevice(vaultPath, targetDeviceId);
    if (targetDeviceId !== deviceId) {
      if ((targetDevice.instructions.version || 0) < 1) {
        throw new Error(`${targetDeviceId} must sync with a profile-capable SkillSync version first`);
      }
      await setGlobalInstructionsProfile({ vaultPath, deviceId: targetDeviceId, profile: null });
      await syncInstructionChanges(config);
      console.log(`Queued global AGENTS.md disable for ${targetDeviceId}; it will apply on that device's next sync.`);
      return;
    }
    const result = await disableGlobalInstructions(local);
    await syncInstructionChanges(config);
    console.log(result.disabled
      ? `Global AGENTS.md sync disabled for ${targetDeviceId}. Standalone local copies remain.`
      : `Global AGENTS.md sync was not configured on ${targetDeviceId}.`);
    return;
  }
}

function printInstructionBackups(backups) {
  for (const { backup } of backups) console.log(`Preserved previous local path: ${backup}`);
}

// Success output reports backups after the sync; a failed sync must not hide them.
async function syncReportingBackups(config, backups) {
  try {
    await syncInstructionChanges(config);
  } catch (error) {
    printInstructionBackups(backups);
    throw error;
  }
}

function instructionConflictWarning(conflict) {
  return `Claude instructions differ and remain unmanaged: ${conflict}. Import or link that path explicitly to resolve it.`;
}

function printInstructionSyncMessages(result) {
  for (const conflict of result.instructionProviderConflicts || []) console.warn(instructionConflictWarning(conflict));
  printInstructionSyncChanges(result);
}

function printInstructionSyncChanges(result, prefix = '') {
  for (const backup of result.instructionProviderBackups || []) {
    console.log(`${prefix}Preserved matching Claude instructions before linking: ${backup}.`);
  }
  if (result.prunedInstructionProfiles?.length) {
    console.log(`${prefix}Removed unused instruction profiles: ${result.prunedInstructionProfiles.join(', ')}.`);
  }
}

async function syncInstructionChanges(config, { pull = false, apply = true, pushChanges = true } = {}) {
  const result = await syncDevice(
    { repoPath: config.repoPath, deviceId: apply ? config.deviceId : undefined },
    { pull, pushChanges },
  );
  printInstructionSyncMessages(result);
}

async function diffSummary(leftPath, rightPath) {
  try {
    const { stdout } = await git(['diff', '--no-index', '--stat', '--', leftPath, rightPath]);
    return stdout.trim();
  } catch (error) {
    return String(error.message).replace(/^git .* failed \(\d+\)\n/, '').trim();
  }
}

async function targetsMatchingSourcePath({ targets, skillName, sourcePath, preferredTargets }) {
  const resolvedSource = path.resolve(sourcePath);
  if (path.basename(resolvedSource) !== skillName) return [];
  // Comparing parents keeps unmanaged leaf symlinks from approving outside sources.
  const sourceParent = await realpath(path.dirname(resolvedSource));
  const matching = [];
  for (const targetName of preferredTargets) {
    const targetConfig = targets[targetName];
    if (!targetConfig) continue;
    const targetRoot = await realpath(path.resolve(expandHome(targetConfig.path))).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (sourceParent === targetRoot) matching.push(targetName);
  }
  return matching;
}

async function chooseConflictAction({ explicit, skillName, canUseVault }) {
  if (explicit) return explicit;
  if (!process.stdin.isTTY) return 'skip';
  return promptMenu('select', {
    message: `${skillName} already exists in the vault with different content. What should SkillSync do?`,
    pageSize: 4,
    choices: [
      { name: canUseVault ? 'Keep vault version and replace local with vault-managed projection' : 'Keep vault version and skip this local copy', value: 'use-vault' },
      { name: 'Overwrite vault with this local/source version', value: 'overwrite-vault' },
      { name: 'Save this local/source version under a different name', value: 'rename' },
      { name: 'Skip for now', value: 'skip' },
    ],
  }, 'skip');
}

async function renamedSkillName({ explicit, currentName }) {
  if (explicit && explicit !== currentName) return explicit;
  if (!process.stdin.isTTY) throw new Error(`--conflict rename requires --as <new-name> for ${currentName}`);
  const { input } = await import('@inquirer/prompts');
  return input({ message: `New vault name for ${currentName}:`, default: `${currentName}-local` });
}

async function planSkillAdd({ config, sourcePath, name, flags, targets, pending }) {
  async function compare(candidate) {
    const comparison = await compareSkillToVault({ vaultPath: config.repoPath, sourcePath, name: candidate });
    // Earlier selections can occupy a name even though nothing has been copied yet.
    const previous = pending?.get(comparison.name);
    if (!previous) return comparison;
    return {
      ...comparison,
      path: previous.sourcePath,
      status: previous.sourceHash === comparison.sourceHash ? 'identical' : 'different',
    };
  }

  let comparison = await compare(name);
  let action = 'add';
  if (comparison.status === 'different') {
    console.log(`\n${comparison.name} already exists in the vault with different content.`);
    const summary = await diffSummary(comparison.path, sourcePath);
    if (summary) console.log(`Diff summary:\n${summary}\n`);
    action = await chooseConflictAction({ explicit: flags['--conflict'], skillName: comparison.name, canUseVault: Boolean(targets.length) });
    if (action === 'rename') {
      const newName = await renamedSkillName({ explicit: flags['--as'] ?? flags['--name'], currentName: comparison.name });
      comparison = await compare(newName);
      if (comparison.status === 'different') {
        throw new Error(`Skill already exists in vault with different content: ${comparison.name}`);
      }
    }
  }
  if (action !== 'skip' && action !== 'use-vault') {
    pending?.set(comparison.name, { sourcePath, sourceHash: comparison.sourceHash });
  }
  return { sourcePath, name: comparison.name, targets, action };
}

async function applySkillAdd(config, { sourcePath, name, targets, action }) {
  if (action === 'skip') return { name, status: 'skipped-conflict' };
  if (action === 'refused-name') return { name, status: 'refused-name' };
  const vaultPath = config.repoPath;
  if (action === 'use-vault' && !targets.length) {
    console.log(`Keeping vault version for ${name}; local/source copy was left unchanged because no matching local target is configured.`);
    return { name, status: 'kept-vault' };
  }

  const added = await addSkillWithTargets({
    vaultPath, deviceId: config.deviceId, sourcePath, name, targets,
    overwrite: action === 'overwrite-vault', keepVault: action === 'use-vault',
  });
  const status = action === 'rename' ? 'renamed' : added.status;
  if (!targets.length || action === 'rename') return { name, status };
  const local = await requireLocalPathState(vaultPath, config.deviceId);
  const matches = await targetsMatchingSourcePath({ targets: local.targets, skillName: name, sourcePath, preferredTargets: targets });
  if (!matches.length) return { name, status };
  const linked = {
    added: 'added-and-linked',
    identical: 'consolidated',
    overwritten: 'overwritten-and-linked',
    'kept-vault': 'replaced-local-with-vault',
  };
  return { name, status: linked[status], replaceUnmanagedPaths: await exists(sourcePath) ? [path.resolve(sourcePath)] : [] };
}

async function addSkills({ config, skills, flags }) {
  const pending = new Map();
  const plans = [];
  for (const skill of skills) {
    plans.push(await planSkillAdd({ config, flags, pending, ...skill }).catch((error) => {
      // One folder whose name the vault refuses does not stop the rest.
      if (error.code !== 'SKILLSYNC_DECOMPOSED_NAME') throw error;
      return { name: skill.name, action: 'refused-name' };
    }));
  }
  const results = [];
  for (const plan of plans) results.push(await applySkillAdd(config, plan));
  await publishSkillAdds(config, results);
  return results;
}

async function publishSkillAdds(config, results) {
  const applied = results.filter(({ status }) => status !== 'skipped-conflict' && status !== 'refused-name');
  if (!applied.length) return;
  await publishLocalChanges(config, applied.map(({ name }) => name), {
    replaceUnmanagedPaths: applied.flatMap((result) => result.replaceUnmanagedPaths || []),
  });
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
    'refused-name': 'skipped because its name is in decomposed Unicode; rename the folder or give its SKILL.md an ASCII name',
  };
  return `${result.name}: ${labels[result.status] || result.status}`;
}

async function addSkill({ args: [source], flags, config: menuConfig }) {
  const sourcePath = expandHome(source);
  if (flags['--no-install'] && (flags.targets || flags['--global'] || flags['--all-targets'])) {
    throw new Error('--no-install cannot be combined with install destinations');
  }

  if (isRemoteSkillSource(source) && !await exists(sourcePath)) {
    return addRemoteSkills(source, flags, menuConfig);
  }

  const remoteOnly = ['--list', '-l', '--skill', '-s', '--full-depth'].find((flag) => flags[flag]);
  if (remoteOnly) throw new Error(`${remoteOnly} requires a Git source. A local source must be a single skill folder.`);
  const config = await configured({ config: menuConfig });
  const targets = await chooseInstallTargets(config, flags);
  if (targets === null) return;
  const plan = await planSkillAdd({ config, sourcePath, name: flags['--name'], flags, targets });
  if (menuConfig && plan.action !== 'skip') await refreshChangedRegistryEntries(config.repoPath);
  const result = await applySkillAdd(config, plan);
  await publishSkillAdds(config, [result]);
  console.log(resultSummary(result));
}

async function addRemoteSkills(source, flags, menuConfig) {
  const { skills: wanted = [], '--name': name, '--full-depth': fullDepth } = flags;
  const listOnly = flags['--list'] || flags['-l'];
  const cloned = await cloneSkillSource(source);
  try {
    const discovered = await discoverSkillFolders(cloned.path, { fullDepth });
    if (!discovered.length) throw new Error(`No SKILL.md files found in ${source}`);
    if (flags.lists?.skills) {
      checkListNames(flags, 'skills', discovered.flatMap((skill) => [skill.name, path.basename(skill.path)]), '--skill');
    }
    const matching = selectDiscoveredSkills(discovered, wanted);

    if (listOnly) {
      console.log(`Found ${matching.length} skill${matching.length === 1 ? '' : 's'} in ${source}:`);
      for (const skill of matching) console.log(`- ${skill.name} (${skill.relative})`);
      return;
    }

    let selected = matching;
    if (!wanted.length && matching.length > 1 && process.stdin.isTTY) {
      selected = await promptMenu('checkbox', {
        loop: true,
        message: `Select skills to add from ${source}`,
        choices: matching.map((skill) => ({ name: `${skill.name} (${skill.relative})`, value: skill })),
      }, []);
    }
    if (!selected.length) {
      console.log('No skills selected.');
      return;
    }
    if (name && selected.length !== 1) {
      throw new Error('--name requires exactly one selected skill; use --skill to select one');
    }

    const config = await configured({ config: menuConfig });
    const targets = await chooseInstallTargets(config, flags);
    if (targets === null) return;
    if (menuConfig) await refreshChangedRegistryEntries(config.repoPath);
    const results = await addSkills({
      config,
      flags,
      skills: selected.map((skill) => ({ sourcePath: skill.path, name: name || skill.name, targets })),
    });

    console.log(`Processed ${results.length} skill${results.length === 1 ? '' : 's'} from ${source}:`);
    for (const result of results) console.log(`- ${resultSummary(result)}`);
  } finally {
    await cloned.cleanup();
  }
}

async function importSkills({ args: [agent], flags, config: menuConfig }) {
  const importSource = importSourceForAgent(agent);
  const config = await configured({ config: menuConfig });
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const found = await unmanagedSkillFolders({
    vaultPath: config.repoPath,
    targets: device.targets,
    skills: await discoverSkillFolders(expandHome(importSource.root), { skipVendor: true }),
  });
  if (!found.length) {
    console.log(`No unmanaged ${importSource.label} skills found under ${importSource.root}`);
    return;
  }
  let selected = found;
  if (process.stdin.isTTY) {
    selected = await promptMenu('checkbox', {
      loop: true,
      message: `Select ${importSource.label} skills to import into the vault`,
      choices: found.map((skill) => ({ name: `${skill.name} (${skill.relative})`, value: skill })),
    }, []);
  }
  if (menuConfig && selected.length) await refreshChangedRegistryEntries(config.repoPath);
  const skills = [];
  for (const { name, path: sourcePath } of selected) {
    const targets = await targetsMatchingSourcePath({
      targets: device.targets, skillName: name, sourcePath, preferredTargets: [importSource.name],
    });
    skills.push({ name, sourcePath, targets });
  }
  for (const result of await addSkills({ config, skills, flags })) console.log(resultSummary(result));
}

async function chooseImportSource() {
  const names = supportedImportSources();
  return promptMenu('select', {
    message: 'Import skills from which local agent?',
    pageSize: names.length,
    choices: names.map((name) => {
      const source = importSourceForAgent(name);
      return { name: `${source.label} (${source.root})`, value: source.name };
    }),
  });
}

async function install({ args: [skillName], flags }) {
  const config = await loadConfig();
  const deviceId = requestedDeviceId(config, flags);
  await configured({ config });
  await pullBeforeEdit(config, deviceId, async () => (
    Object.hasOwn((await loadRegistry(config.repoPath)).skills, skillName)
  ));
  const device = await requireKnownDevice(config.repoPath, deviceId);
  const targets = selectedTargets(flags, device);
  await installSkill({ vaultPath: config.repoPath, deviceId, skillName, targets });
  await publishLocalChanges(config, [skillName]);
  if (!Object.hasOwn((await loadRegistry(config.repoPath)).skills, skillName)) {
    // Publishing pulled in a deletion from another device.
    await uninstallSkill({ vaultPath: config.repoPath, deviceId, skillName });
    await publishLocalChanges(config, [skillName]);
    throw new Error(`${skillName} was not installed. Another device deleted it from the vault.`);
  }
  console.log(deviceId === config.deviceId
    ? `Installed ${skillName} on this device.`
    : `Assigned ${skillName} to ${deviceId}; it will apply on that device's next sync.`);
}

async function uninstall({ args: [skillName], flags }) {
  const config = await loadConfig();
  const deviceId = requestedDeviceId(config, flags);
  await configured({ config });
  await pullBeforeEdit(config, deviceId);
  const device = await requireKnownDevice(config.repoPath, deviceId);
  // A target the device doesn't have is a typo, unless it was removed while another device assigned the skill to it.
  const assigned = assignedTargets(device, skillName);
  const targets = selectedTargets(flags, device, assigned);
  const unknown = targets?.find((name) => !isGlobalInstallTarget(name)
    && !Object.hasOwn(device.targets, name)
    && !assigned.includes(name));
  if (unknown) throw new Error(`Unknown target on ${deviceId}: ${unknown}`);
  const { removed } = await unassignSkills({
    vaultPath: config.repoPath,
    deviceId,
    skillNames: [skillName],
    targets,
  });
  if (!removed) {
    throw new Error(`No matching assignment for ${skillName} on ${deviceId}${targets ? ` (${targets.join(', ')})` : ''}`);
  }
  await publishLocalChanges(config, [skillName]);
  console.log(deviceId === config.deviceId
    ? `Removed ${skillName} from this device.`
    : `Removed the ${skillName} assignment from ${deviceId}; it will apply on that device's next sync.`);
}

async function deleteSkill({ args: [skillName], flags: { '--yes': yes } }) {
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
  await publishLocalChanges(config, [skillName]);
  console.log(`Deleted ${skillName} from the vault.`);
}

function selectedTargets(flags, device, assigned = []) {
  const { targets, '--global': global } = flags;
  if (flags.lists?.targets) checkListNames(flags, 'targets', [...Object.keys(device.targets), ...assigned], '--target');
  return global ? ['global', ...(targets || []).filter((name) => name !== 'global')] : targets;
}

async function chooseInstallTargets(config, flags) {
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const explicit = selectedTargets(flags, device);
  const available = Object.keys(device.targets || {}).sort();
  if (explicit?.includes('*') || flags['--all-targets']) {
    const targets = [...new Set([...available, ...(explicit || []).filter((target) => target !== '*')])];
    if (targets.length) validateRequestedTargets(device, targets);
    return targets;
  }
  if (explicit) {
    validateRequestedTargets(device, explicit);
    return explicit;
  }
  if (flags['--no-install'] || flags['--yes'] || !process.stdin.isTTY || !available.length) return [];
  const shouldInstall = await promptMenu('confirm', { message: 'Install on this device now?', default: true });
  if (shouldInstall === null) return null;
  if (!shouldInstall) return [];
  return promptMenu('checkbox', {
    message: 'Choose local targets (Enter adds to the vault, Esc cancels)',
    pageSize: promptPageSize(available.length, { min: 6, max: 18 }),
    choices: available.map((target) => ({ name: target, value: target, checked: true })),
  });
}

async function deviceCommand({ subcommand, args: [deviceId] }) {
  const config = await configured();
  if (subcommand === 'list') {
    const devices = await listDevices(config.repoPath);
    for (const device of devices) {
      const targets = Object.keys(device.targets || {}).join(', ') || 'no targets';
      console.log(`- ${device.display_name} (${device.device_id})  [${targets} | auto-adopt ${deviceAutoAdoptState(device)} | ${assignedSkillNames(device).size} managed | ${deviceApplyState(device)}]`);
    }
    return;
  }
  if (subcommand === 'show') {
    const device = await requireKnownDevice(config.repoPath, deviceId, { forDisplay: true });
    console.log(`Device: ${device.display_name} (${device.device_id})`);
    console.log(`State: ${deviceApplyState(device)}`);
    console.log(`Managed skills: ${assignedSkillNames(device).size}`);
    console.log('Targets:');
    for (const [name, targetConfig] of Object.entries(device.targets || {})) {
      const location = targetConfig.path ? `: ${targetConfig.path} (${targetConfig.mode})` : '';
      console.log(`- ${name}${location} [auto-adopt ${targetConfig.auto_import ? 'on' : 'off'}]`);
    }
  }
}

async function target({ subcommand, args: [name, value], flags, config: menuConfig }) {
  const config = await configured({ config: menuConfig });
  if (menuConfig) await refreshChangedRegistryEntries(config.repoPath);
  const targetOptions = { vaultPath: config.repoPath, deviceId: config.deviceId, name };
  let message;
  if (subcommand === 'add') {
    const scanPath = flags['--scan-path'];
    const device = await addTarget({
      ...targetOptions,
      targetPath: path.resolve(expandHome(value)),
      mode: flags['--mode'],
      scanPath: scanPath ? path.resolve(expandHome(scanPath)) : undefined,
      autoImport: flags['--no-auto-adopt'] ? false : undefined,
    });
    message = `Added target ${name}: ${value} (auto-adopt ${device.targets[name].auto_import ? 'on' : 'off'})`;
  } else if (subcommand === 'remove') {
    await removeTarget(targetOptions);
    message = `Removed target ${name}`;
  } else {
    await setTargetAutoImport({ ...targetOptions, enabled: value === 'on' });
    message = `Auto-adoption for ${name}: ${value}`;
  }
  await publishLocalChanges(config).catch((error) => {
    if (subcommand === 'remove') console.warn(`${message} locally. Resolve the error below and run skillsync sync.`);
    throw error;
  });
  console.log(message);
}

function deviceAutoAdoptState(device) {
  const values = Object.values(device.targets || {}).map((targetConfig) => Boolean(targetConfig.auto_import));
  if (!values.length) return 'off';
  if (values.every(Boolean)) return 'on';
  if (values.every((value) => !value)) return 'off';
  return 'mixed';
}

function printSharing(sharing) {
  console.log(`Skill sharing: ${sharing ? sharing.targets.join(', ') : 'off'}`);
  if (sharing?.exclude.length) console.log(`Excluded skills: ${sharing.exclude.join(', ')}`);
}

async function shareCommand({ subcommand, flags }) {
  const { targets, exclude = [], '--include-existing': includeExisting, '--dry-run': dryRun } = flags;
  if (subcommand === 'set' && !targets) throw new InputError(`Usage: ${commands.share.subcommands.set.usage}`);
  const config = await configured({ initialize: false });
  const options = { vaultPath: config.repoPath, deviceId: config.deviceId };
  if (subcommand === 'show') {
    const device = await loadLocalDevice(config.repoPath, config.deviceId, { ensure: false });
    printSharing(device.sharing);
    return;
  }
  if (flags.lists?.targets) {
    const device = await loadLocalDevice(config.repoPath, config.deviceId, { ensure: false });
    checkListNames(flags, 'targets', Object.keys(device.targets), '--target');
  }
  if (flags.lists?.exclude) {
    const registry = await loadRegistry(config.repoPath);
    checkListNames(flags, 'exclude', Object.keys(registry.skills), '--exclude');
  }
  const result = await setSkillSharing({
    ...options,
    sharing: subcommand === 'off' ? null : { targets, exclude },
    includeExisting,
    dryRun,
  });
  if (dryRun) console.log('Preview only. No settings or assignments changed.');
  printSharing(result.sharing);
  for (const conflict of result.conflicts) console.warn(`${conflict.name}: ${conflict.reason} ${conflict.path}`);
  for (const change of result.changes) console.log(`${change.name} -> ${change.targets.join(', ')}`);
  if (!dryRun && result.changes.length) await publishLocalChanges(config);
}

async function autoAdoptCommand({ args: [value = 'show'] }) {
  const config = await configured();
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
  await publishLocalChanges(config);
  console.log(`Auto-adoption on ${config.deviceId}: ${enabled ? 'on' : 'off'}`);
}

function parseOnOff(value) {
  return value === 'on' || value === 'true';
}

async function policyCommand({ subcommand, args: [, value] }) {
  const config = await configured();
  if (subcommand === 'show') {
    const vaultConfig = await loadVaultConfig(config.repoPath);
    console.log(`delete-unassigned-skills: ${vaultConfig.policies.delete_unassigned_skills ? 'on' : 'off'}`);
    return;
  }
  if (subcommand === 'set') {
    const enabled = parseOnOff(value);
    await setVaultPolicy({
      vaultPath: config.repoPath,
      name: 'delete_unassigned_skills',
      enabled,
    });
    await publishLocalChanges(config);
    console.log(`delete-unassigned-skills: ${enabled ? 'on' : 'off'}`);
  }
}

function brokenLinkWarning(link) {
  return `Broken skill link [${link.target}]: ${link.path} -> ${link.destination}. Repair or remove the link.`;
}

function printBrokenLinks(links) {
  for (const link of links) console.warn(brokenLinkWarning(link));
}

function conflictWarning({ unit, savedPath }) {
  return `${unit} was changed on two devices at once. The vault has the other device's version and this device's version is in ${savedPath}. `
    + 'Copy anything you still want into the vault, then delete that saved copy.';
}

function keptWarning(unit) {
  return `${unit} was deleted here but changed on another device, so it is still in the vault. Delete it again if you no longer want it.`;
}

function removedLockWarning(lockPath) {
  return `Removed a Git lock left by a crash: ${lockPath}`;
}

function printConflicts({ conflicts, undeleted, removedLocks }) {
  const warnings = [...removedLocks.map(removedLockWarning), ...undeleted.map(keptWarning), ...conflicts.map(conflictWarning)];
  for (const warning of warnings) console.warn(warning);
}

function printBlockedPaths(blockedPaths) {
  for (const reason of blockedPaths) console.warn(`Skipped: ${reason}`);
  // Scripts must be able to tell a partial sync from a complete one.
  if (blockedPaths.length) process.exitCode = 1;
}

async function syncCommand({ flags, config: menuConfig }) {
  const { '--dry-run': dryRun, '--no-pull': noPull, '--discard-local-changes': discardLocalChanges = false } = flags;
  const config = await configured({ initialize: !dryRun, config: menuConfig });
  if (dryRun) {
    const plan = await withVaultContentCache(config.repoPath, () => previewSkillSync({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      discardLocalChanges,
    }));
    printBrokenLinks(plan.brokenLinks);
    console.log('Dry run uses the current local vault and does not pull remote changes.');
    for (const adopted of plan.autoImported) {
      const shared = adopted.sharedTargets.length ? ` (and share with ${adopted.sharedTargets.join(', ')})` : '';
      console.log(`Would auto-adopt ${adopted.name} from ${adopted.target}${shared}: ${adopted.path}`);
    }
    for (const conflict of plan.autoImportConflicts) {
      console.log(`Would skip auto-adoption conflict for ${conflict.name} at ${conflict.path}.${conflict.reason ? `\n${conflict.reason}` : ''}`);
    }
    printBlockedPaths(plan.blockedPaths);
    if (!plan.operations.length) {
      console.log('No skill projection changes.');
      return;
    }
    for (const operation of plan.operations) {
      const action = operation.type === 'remove' ? 'remove' : `${operation.change} ${operation.type}`;
      console.log(`${action}: ${operation.destination}`);
    }
    return;
  }
  const result = await syncVault({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    pull: !noPull,
    discardLocalChanges,
    skipBlockedPaths: true,
    retryFailedPlugins: true,
    updatePlugins: true,
  });
  printBrokenLinks(result.brokenLinks);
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
  printConflicts(result);
  console.log(result.pushed ? 'Synced and pushed changes.' : 'Synced. No local changes to push.');
  printBlockedPaths(result.blockedPaths);
}

async function scanCommand({ flags, config: menuConfig }) {
  const config = await configured({ initialize: false, config: menuConfig });
  const { skillNames } = await withVaultContentCache(config.repoPath, () => (
    inspectVault(config.repoPath, { verifyRegistry: false })
  ));
  const report = await inspectTargets({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    available: new Set(skillNames),
  });
  if (flags['--json']) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`Detected ${report.skills.length} local skill${report.skills.length === 1 ? '' : 's'} on ${report.device_id}.`);
  printBrokenLinks(report.brokenLinks);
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

const REGENERATED_FILES = /(^|\/)(node_modules|__pycache__|\.venv|venv|\.DS_Store)(\/|$)/;

async function localOnlyFiles(vaultPath) {
  return [...await ignoredSkillPaths(vaultPath)]
    .map(([name, files]) => [name, files
      .map((file) => path.posix.relative(`skills/${name}`, file))
      .filter((file) => !REGENERATED_FILES.test(file))])
    .filter(([, files]) => files.length);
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
    if (repoOk) await assertGitWorktreeRoot(config.repoPath);
    healthy &&= repoOk;
    console.log(`${repoOk ? '✓' : '✗'} vault git repo`);
    if (repoOk) {
      for (const { lockPath } of await gitLocks(config.repoPath)) {
        console.log(`✗ Git lock at ${lockPath}. Finish any active Git operation. If Git crashed, sync clears the lock when it gets in the way. Remove it yourself only if its process has stopped.`);
        healthy = false;
      }
    }
    const result = await checkVault(config.repoPath);
    console.log(`✓ vault checked: ${result.skills} skills, ${result.files} files`);
    for (const [name, files] of await localOnlyFiles(config.repoPath)) {
      const more = files.length > 3 ? ` and ${files.length - 3} more` : '';
      console.log(`- ${name}: Git ignores files that other devices will not get: ${files.slice(0, 3).join(', ')}${more}`);
    }
    for (const conflict of await savedConflicts(config.repoPath)) console.log(`- ${conflictWarning(conflict)}`);
    const health = await readSyncHealth(config.repoPath);
    if (health?.failing_since) {
      console.log(`✗ sync ${syncFailure(health)}`);
      healthy = false;
    }
  } catch (error) {
    console.log(`✗ config/vault: ${error.message}`);
    healthy = false;
  }
  if (!healthy) process.exitCode = 1;
}

// The service manager reports success as soon as the process exists, before a broken daemon exits.
const SERVICE_START_MS = 2000;

async function service() {
  const invocation = await daemonInvocation();
  if (platform() === 'darwin') {
    const plistDir = path.join(homedir(), 'Library', 'LaunchAgents');
    const logPath = path.join(homedir(), 'Library', 'Logs', 'skillsync.log');
    await mkdir(plistDir, { recursive: true });
    await mkdir(path.dirname(logPath), { recursive: true });
    const plistPath = path.join(plistDir, 'dev.skillsync.daemon.plist');
    const label = 'dev.skillsync.daemon';
    const plist = renderLaunchAgent({
      label,
      command: invocation.command,
      args: invocation.args,
      logPath,
    });
    await writeFile(plistPath, plist);
    const domain = `gui/${process.getuid()}`;
    await run('launchctl', ['bootout', `${domain}/${label}`]).catch(() => {});
    await bootstrapLaunchAgent({ domain, plistPath });
    await run('launchctl', ['kickstart', '-k', `${domain}/${label}`]);
    await setTimeout(SERVICE_START_MS);
    const { stdout } = await run('launchctl', ['print', `${domain}/${label}`]).catch((error) => {
      throw new Error(`Could not verify the LaunchAgent at ${plistPath}. See ${logPath}\n${error.message}`, { cause: error });
    });
    if (!/^\s*pid = \d+/m.test(stdout)) {
      throw new Error(`Installed ${plistPath}, but the daemon stopped right after it started. See ${logPath}`);
    }
    console.log(`Installed LaunchAgent: ${plistPath}\nLog: ${logPath}`);
    return;
  }
  const systemdDir = path.join(xdgConfigHome() ?? path.join(homedir(), '.config'), 'systemd', 'user');
  await mkdir(systemdDir, { recursive: true });
  const unitPath = path.join(systemdDir, 'skillsync.service');
  const unit = renderSystemdUserService(invocation);
  await writeFile(unitPath, unit);
  await run('systemctl', ['--user', 'daemon-reload']);
  await run('systemctl', ['--user', 'enable', 'skillsync.service']);
  await run('systemctl', ['--user', 'restart', 'skillsync.service']);
  await setTimeout(SERVICE_START_MS);
  await run('systemctl', ['--user', 'is-active', 'skillsync.service']).catch(() => {
    throw new Error(`Installed ${unitPath}, but the daemon stopped right after it started. See: journalctl --user -u skillsync.service -n 20`);
  });
  console.log(`Installed systemd user service: ${unitPath}`);
}

const STUCK_SYNC_MINUTES = 60;

/**
 * Kills this process when a sync never ends, so the service manager starts a fresh one. macOS can stop
 * waking Node's file workers after millions of operations, and nothing in the process recovers from that:
 * https://github.com/libuv/libuv/pull/5351
 */
function killWhenStuck() {
  let minutes = 0;
  // Counting ticks leaves out the time a laptop spends asleep.
  return setInterval(() => {
    minutes += 1;
    if (minutes < STUCK_SYNC_MINUTES) return;
    console.error(`[${new Date().toISOString()}] sync did not finish in ${STUCK_SYNC_MINUTES} minutes; stopping so the service can start again`);
    // process.exit() waits for the stuck workers.
    process.kill(process.pid, 'SIGKILL');
  }, 60_000);
}

const CHECKS_PER_INTERVAL = 8;
const MIN_CHECK_MS = 5000;

/**
 * Ends when the vault has edits to send or GitHub has commits to fetch, and after the interval at the latest.
 * Returns the edits it saw. Passing them to the next wait keeps files that sync leaves alone from causing syncs forever.
 */
async function waitForNextSync(vaultPath, interval, seen) {
  const pause = Math.max(interval / CHECKS_PER_INTERVAL, MIN_CHECK_MS);
  let remaining = interval;
  try {
    while (remaining > pause) {
      await setTimeout(pause);
      remaining -= pause;
      const edits = await uncommittedEdits(vaultPath);
      if ((edits && edits !== seen) || await hasRemoteNews(vaultPath)) return edits;
    }
  } catch {
    // Offline, or a vault that needs attention. The next sync says which.
  }
  await setTimeout(remaining);
  return seen;
}

async function daemon({ flags }) {
  const intervalSeconds = Number(flags['--interval'] ?? '120');
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    throw new Error('Daemon interval must be a positive number of seconds');
  }
  const interval = intervalSeconds * 1000;
  if (interval > 2_147_483_647) {
    throw new Error('Daemon interval must not exceed 2147483.647 seconds');
  }
  const initialConfig = await configured();
  console.log(`SkillSync daemon started for ${initialConfig.repoPath}; interval ${interval / 1000}s`);
  let warned = new Set();
  let seenEdits = null;
  while (true) {
    const watchdog = killWhenStuck();
    let syncedVault = null;
    try {
      const result = await withGitPathCache(async () => {
        const config = await configured();
        syncedVault = config.repoPath;
        return syncVault({
          vaultPath: config.repoPath, deviceId: config.deviceId, skipBlockedPaths: true, updatePlugins: true,
          waitForSyncMs: LEASE_WAIT_MS,
        });
      });
      const warnings = new Set([
        ...result.brokenLinks.map(brokenLinkWarning),
        ...result.removedLocks.map(removedLockWarning),
        ...result.undeleted.map(keptWarning),
        ...result.conflicts.map(conflictWarning),
        ...result.blockedPaths.map((reason) => `skipped: ${reason}`),
        ...result.autoImportConflicts.map((conflict) => (
          `auto-adoption conflict for ${conflict.name} at ${conflict.path}${conflict.reason ? `: ${conflict.reason}` : ''}`
        )),
        ...result.instructionProviderConflicts.map(instructionConflictWarning),
      ]);
      // These last until someone acts, so logging them in every cycle would bury everything else.
      for (const warning of warnings) {
        if (!warned.has(warning)) console.warn(`[${new Date().toISOString()}] ${warning}`);
      }
      warned = warnings;
      for (const adopted of result.autoImported || []) {
        console.log(`[${new Date().toISOString()}] auto-adopted ${adopted.name} from ${adopted.target}`);
      }
      printInstructionSyncChanges(result, `[${new Date().toISOString()}] `);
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
      syncedVault = null;
    }
    clearInterval(watchdog);
    if (syncedVault) seenEdits = await waitForNextSync(syncedVault, interval, seenEdits);
    else await setTimeout(interval);
  }
}

// Prompt fields hold literal paths even when their basename looks like a CLI flag.
function promptPath(value) {
  return value.startsWith('-') ? path.resolve(value) : value;
}

function promptOption(value, flag, usage) {
  return text(value, `Missing value for ${flag}. Usage: ${usage}`);
}

async function runUi() {
  if (!process.stdin.isTTY) return listSkills();
  let config = await loadConfig();
  try {
    config = await configured({ config });
  } catch {
    const shouldSetup = await promptMenu('confirm', { message: 'SkillSync is not set up. Run setup now?', default: true });
    if (!shouldSetup) return;
    await runCommand(['setup']);
    config = await configured();
  }

  while (true) {
    const health = await readSyncHealth(config.repoPath);
    if (health?.failing_since) console.warn(`\nSync is ${syncFailure(health)}`);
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
    const choice = await promptMenu('select', {
      message: 'SkillSync',
      pageSize: promptPageSize(menuChoices.length, { min: 8, max: 12 }),
      choices: menuChoices,
    });
    if (!choice || choice === 'quit') return;
    try {
      if (choice === 'scan' || choice === 'sync') await runCommand([choice], config);
      if (choice === 'skills') await skillsScreen(config);
      if (choice === 'installed') await installedScreen(config);
      if (choice === 'matrix') await matrixScreen(config);
      if (choice === 'devices') await devicesScreen(config);
      if (choice === 'targets') await targetsScreen(config);
      if (choice === 'settings') await settingsScreen(config);
      if (choice === 'add') {
        const source = await promptMenu('input', {
          message: 'Skill folder path:',
          validate: (value) => isRemoteSkillSource(value)
            || checkSkillFolder(expandHome(promptPath(value))).then(() => true, (error) => error.message),
        });
        if (source !== null) await runCommand(['add', promptPath(source)], config);
      }
      if (choice === 'import-local') {
        const source = await chooseImportSource();
        if (source) await runCommand(['import', source], config);
      }
    } catch (error) {
      // A rejected answer changed nothing, so report it and keep the menu open.
      if (!(error instanceof InputError)) throw error;
      console.error(`\nskillsync: ${error.message}`);
    }
  }
}

async function skillsScreen(config) {
  const registry = await refreshChangedRegistryEntries(config.repoPath);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const names = Object.keys(registry.skills).sort();
  if (!names.length) {
    console.log('\nNo skills in vault yet. Use Add/import first.\n');
    return;
  }
  const localByName = localSkillsByName(device, new Set(names));
  const selectionChanges = (selectedNames) => skillSelectionChanges({
    skills: names,
    selected: selectedNames,
    installed: localByName.keys(),
  });
  const selected = await promptMenu('checkbox', {
    message: `Install skills on ${device.display_name}`,
    pageSize: promptPageSize(names.length, { min: 10, max: 32, reservedRows: 5 }),
    instructions: 'Space toggles skills. Enter applies changes. Esc goes back.',
    choices: names.map((name) => ({
      name: name + localTargetLabel(localByName.get(name)),
      short: name,
      value: name,
      checked: localByName.has(name),
    })),
    theme: {
      style: {
        renderSelectedChoices: (choices) => renderSkillSelectionChanges(
          selectionChanges(choices.map((choice) => choice.value)),
        ),
      },
    },
  });
  if (!selected) return;

  const { toInstall, toUninstall } = selectionChanges(selected);
  if (!toInstall.length && !toUninstall.length) {
    console.log('\nNo install changes.\n');
    return;
  }

  let targets = [];
  if (toInstall.length) {
    const currentDevice = await loadLocalDevice(config.repoPath, config.deviceId);
    targets = await chooseTargetsForDevice(currentDevice, { message: 'Install where?' });
    if (!targets.length) return;
  }

  const localToRemove = toUninstall.map((name) => localByName.get(name));
  await inspectSelectedTargets(config.repoPath, device, localToRemove);
  if (localToRemove.some(hasUnmanagedDetectedTargets)) {
    const confirmed = await promptMenu('confirm', {
      message: 'Remove selected local detected skill folders from this device?',
      default: false,
    });
    if (!confirmed) return;
  }
  if (toInstall.length) {
    await installSkills({ vaultPath: config.repoPath, deviceId: config.deviceId, skillNames: toInstall, targets });
  }
  const removedNames = await uninstallLocalSkills(config, device, localToRemove);
  await publishLocalChanges(config, [...toInstall, ...removedNames]);

  const installedText = toInstall.length ? `Installed ${toInstall.join(', ')} to ${targets.join(', ')}.` : '';
  const removedText = removedNames.length ? `Removed ${removedNames.join(', ')} from this device.` : '';
  const summary = [installedText, removedText].filter(Boolean).join(' ');
  if (summary) console.log(`\n${summary}\n`);
}

async function installedScreen(config) {
  const registry = await refreshChangedRegistryEntries(config.repoPath);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const localByName = localSkillsByName(device, new Set(Object.keys(registry.skills)));
  if (!localByName.size) {
    await promptMenu('select', {
      message: `Local skills on ${device.display_name}`,
      pageSize: 1,
      choices: [
        { name: 'No recorded local skills. Run Sync now to refresh device state.', value: 'back' },
      ],
    });
    return;
  }

  const selected = await promptMenu('checkbox', {
    message: `Local skills on ${device.display_name}`,
    pageSize: promptPageSize(localByName.size, { min: 8, max: 28, reservedRows: 5 }),
    instructions: 'Space selects skills. Enter chooses an action. Esc goes back.',
    choices: sortedLocalSkills(localByName).map((skill) => ({
      name: localSkillLabel(skill),
      short: skill.name,
      value: skill.name,
      checked: false,
    })),
  }, []);
  if (!selected.length) return;

  const action = await promptMenu('select', {
    message: `Manage ${selected.length} selected skill${selected.length === 1 ? '' : 's'}`,
    pageSize: 3,
    choices: [
      { name: 'Sync selected from vault', value: 'update', description: 'Update skills at their configured install paths.' },
      { name: 'Uninstall from this device', value: 'uninstall', description: 'Remove selected skills from this device only.' },
      { name: 'Back', value: 'back' },
    ],
  });
  if (!action || action === 'back') return;

  const selectedSkills = selected.map((name) => localByName.get(name)).filter(Boolean);
  await inspectSelectedTargets(config.repoPath, device, selectedSkills);
  if (action === 'update') {
    await updateLocalSkillsFromVault({ config, device, selectedSkills });
    return;
  }

  if (selectedSkills.some(hasUnmanagedDetectedTargets)) {
    console.log('\nLocal-only detected folders are not SkillSync-managed. Removing them deletes those local skill folders from this device only.\n');
  }
  const confirmed = await promptMenu('confirm', {
    message: `Uninstall ${selected.join(', ')} from this device?`,
    default: false,
  });
  if (!confirmed) return;

  const removedNames = await uninstallLocalSkills(config, device, selectedSkills);
  await publishLocalChanges(config, removedNames);
  if (removedNames.length) console.log(`\nRemoved ${removedNames.join(', ')} from this device.\n`);
}

async function inspectSelectedTargets(vaultPath, device, skills) {
  for (const { name, detectedTargets } of skills) {
    for (const target of detectedTargets) {
      target.managed = await isManagedSkillPath({
        vaultPath, device, targetName: target.targetName, skill: { name, path: target.path },
      });
    }
  }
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

async function inspectRemovableTargetPaths({ config, device, targets, skillName }) {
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
    // An add during the prompt can use a vault name different from the name in SKILL.md.
    if (await isManagedSkillPath({
      vaultPath: config.repoPath, device, targetName: target.targetName,
      skill: { name: path.basename(target.absolutePath), path: target.absolutePath },
    })) {
      skipped.push({ ...target, reason: 'SkillSync manages it now' });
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

async function uninstallLocalSkills(config, shownDevice, skills) {
  if (!skills.length) return [];
  const removedNames = [];
  // Recovery needs the roots configured after confirmation. Target cleanup can
  // still finish while we wait for the lock, so check again before removal.
  const { targets } = await loadLocalDevice(config.repoPath, config.deviceId);
  await applyFilesystemPlan({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    roots: Object.values(targets).map((target) => expandHome(target.path)),
    afterApply: async () => {
      const device = await loadLocalDevice(config.repoPath, config.deviceId);
      const eligible = skills.filter((skill) => {
        const names = [...skill.managedTargets, ...skill.detectedTargets.map(({ targetName }) => targetName)];
        const changed = names.find((name) => {
          const shown = shownDevice.targets[name];
          const current = device.targets[name];
          return shown?.path !== current?.path || shown?.scan_path !== current?.scan_path || shown?.mode !== current?.mode;
        });
        if (!changed) return true;
        console.log(`Skipped ${skill.name}: target ${changed} changed while the menu was open.`);
        return false;
      });
      if (!eligible.length) return;

      // Standalone folders still need a fresh ownership and permission check at each removal.
      if (!eligible.some(hasUnmanagedDetectedTargets)) {
        const { removedNames: unassigned } = await unassignSkills({
          vaultPath: config.repoPath, deviceId: config.deviceId, skillNames: eligible.map((skill) => skill.name),
        });
        for (const skill of eligible) {
          if (unassigned.has(skill.name) || skill.detectedTargets.length) removedNames.push(skill.name);
        }
        return;
      }
      for (const skill of eligible) {
        if (await uninstallLocalSkill({ config, device, skill })) removedNames.push(skill.name);
      }
    },
  });
  return removedNames;
}

async function uninstallLocalSkill({ config, device, skill }) {
  const { approved, skipped } = await inspectRemovableTargetPaths({
    config, device, targets: await removableDetectedTargets(device, skill), skillName: skill.name,
  });
  for (const target of approved) {
    await access(path.dirname(target.absolutePath), constants.W_OK | constants.X_OK);
    await requireRemovableDirectory(target.absolutePath);
  }
  const { removed } = await unassignSkills({
    vaultPath: config.repoPath,
    deviceId: config.deviceId,
    skillNames: [skill.name],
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
    const { approved, skipped: unavailable } = await inspectRemovableTargetPaths({
      config, device, targets: candidates, skillName: skill.name,
    });
    skippedPaths.push(...unavailable);
    const targets = new Set(assignedTargets(device, skill.name));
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
    const confirmed = await promptMenu('confirm', {
      message: `Replace ${replacementCount} local detected skill folder${replacementCount === 1 ? '' : 's'} with vault-managed links/copies?`,
      default: false,
    });
    if (!confirmed) return;
  }

  const replaceUnmanagedPaths = [];
  const updatedNames = [];
  const assignments = new Map();
  for (const { skill, replacements, targets } of updates) {
    if (replacements.length) {
      const { skipped: unavailable } = await inspectRemovableTargetPaths({
        config, device, targets: replacements, skillName: skill.name,
      });
      if (unavailable.length) {
        printSkippedLocalPaths(unavailable);
        continue;
      }
      replaceUnmanagedPaths.push(...replacements.map((target) => target.absolutePath));
    }
    const key = JSON.stringify(targets);
    if (!assignments.has(key)) assignments.set(key, { targets, skillNames: [] });
    assignments.get(key).skillNames.push(skill.name);
    updatedNames.push(skill.name);
  }
  if (!updatedNames.length) return;

  for (const { targets, skillNames } of assignments.values()) {
    await installSkills({ vaultPath: config.repoPath, deviceId: config.deviceId, skillNames, targets });
  }
  await publishLocalChanges(config, updatedNames, { replaceUnmanagedPaths });
  console.log(`\nUpdated from vault: ${updatedNames.join(', ')}.${skipped.length ? ` Skipped local-only: ${skipped.join(', ')}.` : ''}\n`);
}

async function devicesScreen(config, { syncFirst = true } = {}) {
  if (syncFirst) {
    await syncDevice(config);
  }
  const devices = await listDevices(config.repoPath);
  const back = Symbol('back');
  const choices = devices.map((device) => {
    const installed = assignedSkillNames(device).size;
    const detected = countDetectedSkills(device);
    const targets = Object.keys(device.targets || {}).join(', ') || 'no targets';
    return {
      name: `${device.display_name} (${device.device_id})  [${detected} local, ${installed} managed]`,
      value: device.device_id,
      description: `${targets} — ${deviceApplyState(device)}`,
    };
  }).concat([{ name: 'Back', value: back }]);
  const deviceId = await promptMenu('select', {
    message: 'Devices',
    choices,
    pageSize: promptPageSize(choices.length, { min: 6, max: 18 }),
  });
  if (!deviceId || deviceId === back) return;
  await deviceDetailScreen(config, deviceId);
}

async function matrixScreen(config) {
  console.log(`\n${await currentSkillMatrix(config)}\n`);
  const action = await promptMenu('select', {
    message: 'Skill matrix',
    choices: [
      { name: 'Edit by skill', value: 'edit-matrix', description: 'Check or uncheck this skill across every device, then apply once.' },
      { name: 'Edit a device', value: 'edit', description: 'Toggle skills or edit their destinations.' },
      { name: 'Back', value: 'back' },
    ],
  });
  if (action === 'edit-matrix') await matrixEditorScreen(config, { syncFirst: false });
  if (action === 'edit') await devicesScreen(config, { syncFirst: false });
}

async function chooseTargetsForDevice(device, {
  message = `Install where on ${device.display_name}?`,
  currentTargets,
} = {}) {
  const editing = currentTargets !== undefined;
  const targetNames = Object.keys(device.targets || {}).sort();
  const selected = new Set(currentTargets ?? (targetNames.length ? targetNames : ['global']));
  const choices = [
    {
      name: 'global: device-level assignment without an agent projection',
      value: 'global',
      checked: selected.has('global'),
    },
    ...targetNames.map((name) => ({
      name: device.targets[name].path
        ? `${name}: ${device.targets[name].path}`
        : name,
      value: name,
      checked: selected.has(name),
    })),
  ];
  return promptMenu('checkbox', {
    message,
    pageSize: promptPageSize(choices.length, { min: 6, max: 18 }),
    choices,
    ...(editing ? {} : { required: true }),
    instructions: editing
      ? 'Space toggles destinations. Enter applies. Clear all to uninstall.'
      : 'Space toggles destinations. Enter confirms. Esc cancels.',
  }, editing ? null : []);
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
  const sortedDevices = [...draftDevices].sort((a, b) => a.device_id.localeCompare(b.device_id));
  const selected = await promptMenu('checkbox', {
    message: `${skillName}: assigned devices`,
    pageSize: promptPageSize(sortedDevices.length, { min: 6, max: 18 }),
    choices: sortedDevices.map((device) => matrixDeviceChoice(device, skillName)),
    instructions: 'Space toggles devices. Enter stages this row. Esc cancels.',
  }, null);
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

async function applyAssignmentDraft({ config, changes, editor }) {
  await applyMatrixAssignments({ vaultPath: config.repoPath, changes, editor });
  return publishLocalChanges(config, changes.map(({ skillName }) => skillName));
}

async function reportUnassignedSkills(vaultPath, changes, prunedSkills) {
  const removed = new Set(changes.filter((change) => !change.after.length).map((change) => change.skillName));
  for (const name of prunedSkills) removed.delete(name);
  if (!removed.size) return;

  // Sync may have picked up assignments that weren't in the editor's draft.
  for (const device of await listDevices(vaultPath)) {
    for (const name of assignedSkillNames(device)) removed.delete(name);
  }
  if (!removed.size) return;

  const names = [...removed].join(', ');
  const { policies } = await loadVaultConfig(vaultPath);
  console.log(policies.delete_unassigned_skills
    ? `Once every device reports these skills absent, SkillSync will remove them from the vault: ${names}.`
    : `These skills now have no assignments but remain in the vault because automatic cleanup is off: ${names}.`);
}

async function matrixEditorScreen(config, { syncFirst = true } = {}) {
  if (!process.stdin.isTTY) {
    throw new Error('The matrix editor needs an interactive terminal. Run: skillsync matrix --edit');
  }
  if (syncFirst) {
    await syncDevice(config);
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
    const action = await promptMenu('select', {
      message: 'Editable skill matrix',
      pageSize: promptPageSize(choices.length, { min: 10, max: 32 }),
      choices,
    });
    if (!action || action === 'back') {
      if (!changes.length || await promptMenu('confirm', { message: 'Discard all staged matrix changes?', default: false })) return;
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
      const confirmed = await promptMenu('confirm', {
        message: `Write ${changes.length} staged matrix change${changes.length === 1 ? '' : 's'} and sync once?`,
        default: true,
      });
      if (!confirmed) continue;
      await syncDevice(config);
      const result = await applyAssignmentDraft({ config, changes });
      console.log('\nMatrix changes saved.');
      if (changes.some((change) => change.deviceId !== config.deviceId)) {
        console.log('Remote device changes will apply automatically on their next sync.');
      }
      await reportUnassignedSkills(config.repoPath, changes, result.prunedSkills);
      if (result.prunedSkills?.length) {
        console.log(`Removed unused vault skills: ${result.prunedSkills.join(', ')}.`);
      }
      console.log('');
      return;
    }
  }
}

async function saveDeviceEdits(config, device, edits) {
  const globalSkills = new Set(device.global_installed);
  const changes = edits.map(({ skillName, after }) => ({
    deviceId: device.device_id,
    displayName: device.display_name,
    skillName,
    before: skillAssignmentTargets(device, skillName, globalSkills),
    after,
  }));
  // Refresh assignments without publishing a device report for a rejected edit.
  await syncVault({ vaultPath: config.repoPath, pushChanges: false });
  return applyAssignmentDraft({ config, changes, editor: 'Devices menu' });
}

async function deviceDetailScreen(config, deviceId) {
  const device = await requireKnownDevice(config.repoPath, deviceId);
  const action = await promptMenu('select', {
    message: `${device.display_name} — ${deviceApplyState(device)}`,
    pageSize: 3,
    choices: [
      { name: 'Toggle installed skills', value: 'skills', description: 'Add or remove vault skills on this device.' },
      { name: 'Edit one skill’s destinations', value: 'destinations', description: 'Choose exact agent targets for one skill.' },
      { name: 'Back', value: 'back' },
    ],
  });
  if (!action || action === 'back') return;
  if (action === 'skills') await deviceSkillsScreen(config, deviceId);
  if (action === 'destinations') await deviceSkillDestinationsScreen(config, deviceId);
}

async function loadDeviceSkillChoices(vaultPath, deviceId, { toggle = false } = {}) {
  const registry = await loadRegistry(vaultPath);
  const device = await requireKnownDevice(vaultPath, deviceId);
  const names = Object.keys(registry.skills).sort();
  const assigned = toggle ? assignedSkillNames(device) : null;
  const globalSkills = new Set(device.global_installed);
  const unassignedSuffix = toggle ? '' : '  [off]';
  const choices = names.map((name) => {
    const targets = skillAssignmentTargets(device, name, globalSkills);
    const suffix = targets.length ? `  [${targets.join(', ')}]` : unassignedSuffix;
    const label = `${name}${suffix}`;
    if (assigned) return { name: label, short: name, value: name, checked: assigned.has(name) };
    return { name: label, value: name };
  });
  return { device, names, assigned, choices };
}

async function deviceSkillsScreen(config, deviceId) {
  const { device, names, assigned, choices } = await loadDeviceSkillChoices(config.repoPath, deviceId, { toggle: true });
  if (!choices.length) {
    console.log('\nNo skills in vault yet. Use Add/import first.\n');
    return;
  }
  const selected = await promptMenu('checkbox', {
    message: `Skills assigned to ${device.display_name}`,
    pageSize: promptPageSize(names.length, { min: 10, max: 32, reservedRows: 5 }),
    instructions: 'Space toggles skills. Enter stages changes. Esc goes back.',
    choices,
  });
  if (!selected) return;
  const { toInstall, toUninstall } = skillSelectionChanges({ skills: names, selected, installed: assigned });
  if (!toInstall.length && !toUninstall.length) {
    console.log('\nNo assignment changes.\n');
    return;
  }
  const targets = toInstall.length ? await chooseTargetsForDevice(device) : [];
  if (toInstall.length && !targets.length) return;
  const confirmed = await promptMenu('confirm', {
    message: `Apply ${toInstall.length} install and ${toUninstall.length} removal change${toInstall.length + toUninstall.length === 1 ? '' : 's'}?`,
    default: true,
  });
  if (!confirmed) return;
  const { prunedSkills: pruned = [] } = await saveDeviceEdits(config, device, [
    ...toInstall.map((skillName) => ({ skillName, after: targets })),
    ...toUninstall.map((skillName) => ({ skillName, after: [] })),
  ]);
  console.log(`\nUpdated ${device.display_name}.${deviceId === config.deviceId ? '' : ' Changes are queued for its next sync.'}${pruned.length ? ` Deleted from vault: ${pruned.join(', ')}.` : ''}\n`);
}

async function deviceSkillDestinationsScreen(config, deviceId) {
  const { device, choices } = await loadDeviceSkillChoices(config.repoPath, deviceId);
  if (!choices.length) {
    console.log('\nNo skills in vault yet. Use Add/import first.\n');
    return;
  }
  const skillName = await promptMenu('select', {
    message: `Choose a skill for ${device.display_name}`,
    pageSize: promptPageSize(choices.length, { min: 10, max: 32 }),
    choices,
  });
  if (!skillName) return;
  const currentTargets = skillAssignmentTargets(device, skillName);
  const targets = await chooseTargetsForDevice(device, {
    message: `${skillName} destinations on ${device.display_name}`,
    currentTargets,
  });
  if (targets === null) return;
  if (JSON.stringify(targets.toSorted()) === JSON.stringify(currentTargets)) {
    console.log('\nNo assignment changes.\n');
    return;
  }
  const syncResult = await saveDeviceEdits(config, device, [{ skillName, after: targets }]);
  console.log(`\nUpdated ${skillName} on ${device.display_name}.${deviceId === config.deviceId ? '' : ' It will apply on the next sync.'}${syncResult.prunedSkills?.length ? ` Deleted from vault: ${syncResult.prunedSkills.join(', ')}.` : ''}\n`);
}

async function targetsScreen(config) {
  const { targets } = await requireLocalPathState(config.repoPath, config.deviceId);
  const choices = Object.entries(targets).map(([name, targetConfig]) => ({
    name: `${name}: ${targetConfig.path} (${targetConfig.mode})${targetConfig.scan_path ? ` scan ${targetConfig.scan_path}` : ''} [auto-adopt ${targetConfig.auto_import ? 'on' : 'off'}]`,
    value: `target:${name}`,
  })).concat([
    { name: 'Add target', value: 'add' },
    { name: 'Back', value: 'back' },
  ]);
  const choice = await promptMenu('select', {
    message: 'Targets on this device',
    choices,
    pageSize: promptPageSize(choices.length, { min: 6, max: 18 }),
  });
  if (!choice || choice === 'back') return;
  if (choice === 'add') {
    const name = await promptMenu('input', { message: 'Target name (codex, claude, opencode, hermes, grok, antigravity, custom):' });
    if (name === null) return;
    const targetPath = await promptMenu('input', { message: 'Target skill directory path:' });
    if (targetPath === null) return;
    const scanPath = await promptMenu('input', { message: 'Optional scan path for existing skills:', default: '' });
    if (scanPath === null) return;
    const autoAdopt = await promptMenu('confirm', {
      message: 'Automatically adopt new local skills created in this target?',
      default: true,
    });
    if (autoAdopt === null) return;
    const { usage } = commands.target.subcommands.add;
    await target({
      config,
      subcommand: 'add',
      args: [newTargetNameArg(name, `Usage: ${usage}`), pathArgument(promptPath(targetPath), `Usage: ${usage}`)],
      flags: {
        '--scan-path': scanPath ? promptOption(promptPath(scanPath), '--scan-path', usage) : undefined,
        '--no-auto-adopt': !autoAdopt,
      },
    });
  } else if (choice.startsWith('target:')) {
    const name = choice.slice('target:'.length);
    const targetConfig = targets[name];
    const action = await promptMenu('select', {
      message: `Manage ${name}`,
      choices: [
        {
          name: `${targetConfig.auto_import ? 'Disable' : 'Enable'} automatic adoption of newly created local skills`,
          value: 'auto-adopt',
        },
        { name: 'Remove target', value: 'remove' },
        { name: 'Back', value: 'back' },
      ],
    });
    if (action === 'auto-adopt') {
      await target({ config, subcommand: 'auto-adopt', args: [targetNameArg(name), targetConfig.auto_import ? 'off' : 'on'] });
    }
    if (action === 'remove'
      && await promptMenu('confirm', { message: `Remove target ${name}?`, default: false })) {
      await target({ config, subcommand: 'remove', args: [targetNameArg(name)] });
    }
  }
}

async function settingsScreen(config) {
  const vaultConfig = await loadVaultConfig(config.repoPath);
  const device = await loadLocalDevice(config.repoPath, config.deviceId);
  const enabled = vaultConfig.policies.delete_unassigned_skills;
  const autoAdopt = deviceAutoAdoptState(device);
  const choice = await promptMenu('select', {
    message: 'Settings',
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
  });
  if (choice === 'toggle-auto-adopt') {
    const next = autoAdopt !== 'on';
    const confirmed = await promptMenu('confirm', {
      message: `${next ? 'Enable' : 'Disable'} auto-adoption for every target on this device?`,
      default: true,
    });
    if (!confirmed) return;
    await refreshChangedRegistryEntries(config.repoPath);
    await setDeviceAutoImport({
      vaultPath: config.repoPath,
      deviceId: config.deviceId,
      enabled: next,
    });
    await publishLocalChanges(config);
    console.log(`\nAuto-adoption on ${device.display_name}: ${next ? 'on' : 'off'}\n`);
    return;
  }
  if (choice === 'toggle-instructions') {
    await instructionProfileSettingsScreen(config, device);
    return;
  }
  if (choice !== 'toggle-prune') return;
  const next = !enabled;
  const confirmed = await promptMenu('confirm', {
    message: `${next ? 'Enable' : 'Disable'} presence-aware cleanup during full sync?`,
    default: false,
  });
  if (!confirmed) return;
  await refreshChangedRegistryEntries(config.repoPath);
  await setVaultPolicy({
    vaultPath: config.repoPath,
    name: 'delete_unassigned_skills',
    enabled: next,
  });
  await publishLocalChanges(config);
  console.log(`\ndelete-unassigned-skills: ${next ? 'on' : 'off'}\n`);
}

async function instructionProfileSettingsScreen(config, device) {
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
  const choice = await promptMenu('select', {
    message: 'Global AGENTS.md profiles',
    choices,
  }, 'back');
  if (!choice || choice === 'back') return;
  if (choice.startsWith('use:')) {
    await instructionsCommand({ subcommand: 'use', args: [instructionProfileArg(choice.slice('use:'.length))], config });
    return;
  }
  if (choice === 'import') {
    const sourcePath = await promptMenu('input', {
      message: 'Existing global instructions path',
      default: agents?.path || DEFAULT_GLOBAL_INSTRUCTIONS_PATH,
    });
    if (sourcePath === null) return;
    const name = await promptMenu('input', {
      message: 'Profile name',
      default: config.deviceId,
    });
    if (name === null) return;
    const { usage } = instructionsSpec.subcommands.import;
    await instructionsCommand({
      subcommand: 'import',
      config,
      flags: {
        '--name': instructionProfileArg(promptOption(name, '--name', usage)),
        '--from': promptOption(promptPath(sourcePath), '--from', usage),
      },
    });
    return;
  }
  if (choice === 'fork') {
    const name = await promptMenu('input', {
      message: 'New independent profile name',
      default: `${config.deviceId}-personal`,
    });
    if (name === null) return;
    await instructionsCommand({ subcommand: 'fork', args: [instructionProfileArg(name)], config });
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
    const targetPath = await promptMenu('input', {
      message: 'Additional global instructions path',
      default: suggestedPath,
    });
    if (targetPath === null) return;
    await runCommand(['instructions', 'link', promptPath(targetPath)], config);
    return;
  }
  if (choice === 'unlink') {
    const targetPath = await promptMenu('select', {
      message: 'Global instructions path to unlink',
      choices: unlinkablePaths.map((candidate) => ({
        name: candidate,
        value: candidate,
      })),
    });
    if (targetPath === null) return;
    await runCommand(['instructions', 'unlink', promptPath(targetPath)], config);
    return;
  }
  if (choice === 'disable'
    && await promptMenu('confirm', {
      message: 'Disable global AGENTS.md sync and leave standalone local copies?',
      default: false,
    })) {
    await runCommand(['instructions', 'disable'], config);
  }
}

async function version() {
  console.log(await releaseVersion());
}

function usageLines(specs, prefix = 'skillsync') {
  const isAlias = ([, spec], index, entries) => entries.findIndex(([, other]) => other === spec) < index;
  return Object.entries(specs)
    .filter((entry, ...rest) => !isAlias(entry, ...rest) && ![help, runUi].includes(entry[1].run))
    .flatMap(([name, spec]) => (
      spec.subcommands ? usageLines(spec.subcommands, `${prefix} ${name}`) : [spec.usage || `${prefix} ${name}`]
    ));
}

function commandHelp(specs, prefix) {
  console.log(`Usage:\n  ${usageLines(specs, prefix).join('\n  ')}\n\nRun skillsync help to list every command.`);
}

function help() {
  console.log(`SkillSync\n\nUsage:\n  ${['skillsync                 Open TUI', ...usageLines(commands)].join('\n  ')}\n`);
}
