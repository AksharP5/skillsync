import { createReadStream, lstatSync, readdirSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { forgetContent, readUnlessUnchanged } from './content-cache.js';
import { OWNERSHIP_MARKER, assertSafePathSegment, pathInfo, readFileForScan } from './fs.js';
import { globalInstructionsVaultPath, instructionProfilePathError } from './instructions.js';
import { isMarketplaceSource, isPluginReportPath } from './plugins.js';
import { git, hashStoredSkills, hashSyncedDirectory, ignoredSkillPaths, isGitRepo, newPathClash, readGitBlobs } from './git.js';

const GIT_ENTRY = '.git';
const LOCAL_STATE_ENTRY = '.skillsync-local';
const VAULT_DIRECTORIES = new Set(['skills', 'devices', 'state']);
const STREAM_BYTES = 1024 * 1024;
const LINE_BYTES = 64 * 1024;
const SECRET_PATTERNS = [
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['API key', /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/],
];

// Scan clean text once. When there is a match, report the same highest-priority type as before.
const POSSIBLE_SECRET = new RegExp(SECRET_PATTERNS.map(([, pattern]) => pattern.source).join('|'));

function secretType(text) {
  if (!POSSIBLE_SECRET.test(text)) return null;
  return SECRET_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] || null;
}

async function detectedSecret(filePath) {
  let tail = '';
  for await (const chunk of createReadStream(filePath, { highWaterMark: STREAM_BYTES })) {
    // The patterns are ASCII, so decoding one byte per character finds the same matches faster.
    const text = tail + chunk.toString('latin1');
    const detected = secretType(text);
    if (detected) return detected;
    tail = text.slice(-512);
  }
  return null;
}

async function contentProblems(filePath, size, parsesJson) {
  // Opening a stream costs more than reading a typical skill file. JSON is always checked whole.
  if (size <= STREAM_BYTES || path.extname(filePath) === '.json') {
    return bufferProblems(await readFileForScan(filePath, size), parsesJson);
  }
  const secret = await detectedSecret(filePath);
  return secret ? [`Possible ${secret}`] : [];
}

function bufferProblems(content, parsesJson) {
  const secret = secretType(content.toString('latin1'));
  const problems = secret ? [`Possible ${secret}`] : [];
  if (!parsesJson) return problems;
  try {
    JSON.parse(content.toString('utf8'));
  } catch {
    problems.push('Invalid JSON');
  }
  return problems;
}

/** Finds secrets in the lines a patch adds, without holding the patch in memory. */
function addedLineInspector() {
  const errors = new Set();
  let currentPath = null;
  let additionPrefix = null;
  let rest = '';
  function inspectLine(line) {
    if (line.startsWith('diff --')) {
      currentPath = null;
      additionPrefix = null;
      return;
    }
    if (!additionPrefix && line.startsWith('+++ ')) {
      const candidate = Buffer.from(line.slice(4), 'latin1').toString('utf8');
      currentPath = candidate === '/dev/null'
        ? null
        : candidate.replace(/^b\//, '');
      return;
    }
    const hunk = /^(@{2,}) /.exec(line);
    if (hunk) {
      // Combined diffs carry one marker per parent. Scan lines added relative to every parent.
      additionPrefix = '+'.repeat(hunk[1].length - 1);
      return;
    }
    if (!additionPrefix || !line.startsWith(additionPrefix)) return;
    const detected = secretType(line.slice(additionPrefix.length));
    if (detected) errors.add(`Possible ${detected} in an unpushed commit${currentPath ? `: ${currentPath}` : ''}`);
  }
  return {
    write(chunk) {
      const lines = (rest + chunk.toString('latin1')).split('\n');
      rest = lines.pop();
      for (const line of lines) inspectLine(line);
      if (rest.length <= LINE_BYTES) return;
      inspectLine(rest);
      // Keep the start, which says what kind of line this is, and enough to match a secret split across chunks.
      rest = `${rest.slice(0, 16)}\0${rest.slice(-512)}`;
    },
    end() {
      inspectLine(rest);
      return [...errors];
    },
  };
}

/** `skillOf` names the skill folder that owns a file, so that each skill is remembered as one unit. */
async function inspectTree(rootPath, {
  skillOf,
  ignoreRootEntries = new Set(),
  rejectOwnershipMarkers = false,
  captureDirectories,
  untrustedJson = () => false,
} = {}) {
  const errors = [];
  const paths = [];
  const individualFiles = [];
  // Small files share one validation record per skill. Larger files keep their own.
  const skills = new Map();
  const directories = captureDirectories && new Map();

  function walk(current, relative = '') {
    const info = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!info) {
      errors.push(`Missing path: ${relative || current}`);
      return;
    }
    if (info.isSymbolicLink()) {
      errors.push(`Symlinks are not allowed: ${relative || current}`);
      return;
    }
    if (info.isFile()) {
      if (rejectOwnershipMarkers && path.basename(relative) === OWNERSHIP_MARKER) {
        errors.push(`Reserved file name: ${relative}`);
        return;
      }
      paths.push(relative);
      const folder = skillOf(relative);
      if (folder !== null) {
        if (!skills.has(folder)) skills.set(folder, []);
        skills.get(folder).push([folder ? relative.slice(folder.length + 1) : relative, info]);
        if (info.size <= STREAM_BYTES) return;
      }
      individualFiles.push({ path: current, relative, info });
      return;
    }
    if (!info.isDirectory()) {
      errors.push(`Unsupported file type: ${relative || current}`);
      return;
    }

    const entries = readdirSync(current, { withFileTypes: true });
    // Preserve the listing order used by vault-specific diagnostics.
    if (captureDirectories?.has(relative)) directories.set(relative, entries.slice());
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!relative && ignoreRootEntries.has(entry.name)) continue;
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.name === '.git') {
        errors.push(`Nested Git metadata is not allowed: ${childRelative}`);
        continue;
      }
      walk(current + path.sep + entry.name, childRelative);
    }
  }

  walk(rootPath);
  for (const { path: filePath, relative, info } of individualFiles) {
    const parsesJson = path.extname(filePath) === '.json' && !untrustedJson(relative);
    const problems = await readUnlessUnchanged(parsesJson ? 'json' : 'file', filePath, [['', info]], () => (
      contentProblems(filePath, info.size, parsesJson)
    ));
    for (const problem of problems) errors.push(`${problem}: ${relative}`);
  }
  // The walk's order depends on the locale, which can differ between the daemon and a terminal.
  for (const members of skills.values()) members.sort(([left], [right]) => (left < right ? -1 : 1));
  return { errors, paths, skills, directories };
}

async function inspectSmallSkillFiles(rootPath, skills, checked) {
  const errors = [];
  for (const [folder, members] of skills) {
    const directory = path.join(rootPath, folder);
    const found = await readUnlessUnchanged('skill', directory, members, async () => {
      const problems = [];
      for (const [name, { size }] of members) {
        if (size > STREAM_BYTES) continue;
        const file = directory + path.sep + name;
        const inFile = checked?.get(file) ?? await contentProblems(file, size, path.extname(name) === '.json');
        if (inFile.length) problems.push([name, inFile]);
      }
      return problems;
    });
    for (const [name, problems] of found) {
      const relative = folder ? `${folder}/${name}` : name;
      for (const problem of problems) errors.push(`${problem}: ${relative}`);
    }
  }
  return errors;
}

function validationError(label, errors) {
  return Object.assign(
    new Error(`${label} failed:\n${errors.map((error) => `- ${error}`).join('\n')}`),
    { code: 'SKILLSYNC_CHECK_FAILED' },
  );
}

export async function checkSkillFolder(sourcePath) {
  const files = await inspectSkillFolder(sourcePath);
  return { files: files.length };
}

export async function inspectSkillFolder(sourcePath) {
  const root = path.resolve(sourcePath);
  const rootInfo = lstatSync(root, { throwIfNoEntry: false });
  const errors = [];
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
    throw validationError('Skill check', [`Skill path must be a regular directory: ${root}`]);
  }

  const skillFile = path.join(root, 'SKILL.md');
  const skillInfo = lstatSync(skillFile, { throwIfNoEntry: false });
  if (!skillInfo?.isFile() || skillInfo.isSymbolicLink()) {
    errors.push(`Skill folder must contain a regular SKILL.md file: ${root}`);
  }
  const inspected = await inspectTree(root, {
    skillOf: () => '',
    ignoreRootEntries: new Set(['.git']),
    rejectOwnershipMarkers: true,
  });
  errors.push(...inspected.errors, ...await inspectSmallSkillFiles(root, inspected.skills));
  if (errors.length) throw validationError('Skill check', errors);
  return inspected.skills.get('') ?? [];
}

async function readRequiredJson(vaultPath, relative, errors) {
  const file = path.join(vaultPath, relative);
  try {
    if ((await pathInfo(file))?.isFile()) return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    // Use the same diagnostic for missing, unreadable, and malformed metadata.
  }
  errors.push(`Missing or invalid JSON: ${relative}`);
  return null;
}

// A completed plain-vault registry update can leave only its empty lease directory.
async function emptyReferencesDirectory(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries.length === 1 && entries[0].name === 'references' && entries[0].isDirectory()
    && (await readdir(path.join(directory, 'references'))).length === 0;
}

async function vaultDirectoryEntries(vaultPath, relative, errors, { required = false } = {}) {
  const directory = path.join(vaultPath, relative);
  const info = await pathInfo(directory);
  if (info?.isDirectory()) return readdir(directory, { withFileTypes: true });
  if (info) errors.push(`Expected directory: ${relative}`);
  else if (required) errors.push(`Missing directory: ${relative}`);
  return [];
}

function validateNamedJsonFiles(entries, directory, label, errors) {
  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name) !== '.json') continue;
    const name = path.basename(entry.name, '.json');
    try {
      assertSafePathSegment(name, label);
    } catch (error) {
      errors.push(`${directory}/${entry.name}: ${error.message}`);
    }
  }
}

export async function checkVault(vaultPath, options) {
  const { files, skillNames } = await inspectVault(vaultPath, options);
  return { files, skills: skillNames.length };
}

export async function inspectVault(vaultPath, { verifyRegistry = true } = {}) {
  const root = path.resolve(vaultPath);
  const rootInfo = await pathInfo(root);
  if (!rootInfo?.isDirectory()) {
    throw validationError('Vault check', [`Vault is not a directory: ${root}`]);
  }

  const gitBacked = Boolean(await pathInfo(path.join(root, GIT_ENTRY)));
  const localState = await pathInfo(path.join(root, LOCAL_STATE_ENTRY));
  const inspected = await inspectTree(root, {
    skillOf: (relative) => /^skills\/[^/]+(?=\/)/.exec(relative)?.[0] ?? null,
    ignoreRootEntries: new Set([GIT_ENTRY, LOCAL_STATE_ENTRY]),
    rejectOwnershipMarkers: true,
    captureDirectories: VAULT_DIRECTORIES,
    // One device's malformed plugin report must not stop every device's sync.
    // checkPendingGitHistory still keeps a push from introducing one.
    untrustedJson: isPluginReportPath,
  });
  const errors = [];
  for (const relative of inspected.paths) {
    const error = instructionProfilePathError(relative);
    if (error) errors.push(error);
  }
  const skillFiles = new Map([...inspected.skills].map(([folder, files]) => [path.posix.basename(folder), files]));
  if (gitBacked && localState
    && (!localState.isDirectory() || !await emptyReferencesDirectory(path.join(root, LOCAL_STATE_ENTRY)))) {
    errors.push(`Reserved local state path in Git-backed vault: ${LOCAL_STATE_ENTRY}`);
  }
  const unsafeTree = inspected.errors.some((error) => (
    error.startsWith('Symlinks are not allowed:')
    || error.startsWith('Unsupported file type:')
  ));
  const registry = await readRequiredJson(root, 'registry.json', errors);
  const config = await readRequiredJson(root, 'vault.json', errors);
  if (config?.version !== 1
    || !config.policies
    || typeof config.policies !== 'object'
    || typeof config.policies.delete_unassigned_skills !== 'boolean'
  ) {
    errors.push('vault.json has an unsupported shape');
  }

  const skillEntries = inspected.directories.get('skills')
    ?? await vaultDirectoryEntries(root, 'skills', errors, { required: true });
  const skillNames = [];
  for (const entry of skillEntries) {
    if (!entry.isDirectory()) continue;
    try {
      skillNames.push(assertSafePathSegment(entry.name, 'Skill name'));
    } catch (error) {
      errors.push(`skills/${entry.name}: ${error.message}`);
      continue;
    }
    if (skillFiles.get(entry.name)?.some(([name]) => name === 'SKILL.md')) continue;
    const skillFile = path.posix.join('skills', entry.name, 'SKILL.md');
    const info = await pathInfo(path.join(root, skillFile));
    if (!info?.isFile() || info.isSymbolicLink()) {
      errors.push(`Skill folder must contain a regular SKILL.md file: skills/${entry.name}`);
    }
  }

  const checked = new Map();
  function inspectContent(file, content) {
    checked.set(file, bufferProblems(content, path.extname(file) === '.json'));
  }
  let registryStale = false;
  function staleRegistry(message) {
    registryStale = true;
    errors.push(message);
  }
  if (verifyRegistry) {
    if (registry?.version !== 1
      || !registry.skills
      || typeof registry.skills !== 'object'
      || Array.isArray(registry.skills)) {
      errors.push('registry.json has an unsupported shape');
    } else {
      const actualNames = skillNames.sort();
      const remainingRegisteredNames = new Set(Object.keys(registry.skills));
      const ignoredPaths = actualNames.length && !unsafeTree ? await ignoredSkillPaths(root) : new Map();
      const differing = [];
      for (const name of actualNames) {
        remainingRegisteredNames.delete(name);
        const entry = registry.skills[name];
        if (!entry || entry.path !== path.posix.join('skills', name)) {
          staleRegistry(`Registry entry is missing or invalid: ${name}`);
          continue;
        }
        if (ignoredPaths.get(name)?.includes(`skills/${name}/SKILL.md`)) {
          errors.push(`Git ignores skills/${name}/SKILL.md, so other devices would get a broken skill. `
            + `To find the ignore rule, run git check-ignore -v skills/${name}/SKILL.md in ${root}`);
        }
        if (!unsafeTree) {
          const legacy = typeof entry.hash === 'string' && entry.hash.startsWith('sha256:');
          const hash = await hashSyncedDirectory(root, path.posix.join('skills', name), ignoredPaths.get(name) ?? [], {
            legacy, inspected: { files: skillFiles.get(name) ?? [], expected: entry.hash, inspectContent },
          });
          if (entry.hash !== hash) differing.push(name);
        }
      }
      const storedHashes = await hashStoredSkills(root, differing);
      for (const name of differing) {
        if (registry.skills[name].hash !== storedHashes.get(name)) staleRegistry(`Registry hash is stale: ${name}`);
      }
      for (const name of [...remainingRegisteredNames].sort()) {
        staleRegistry(`Registry entry has no skill folder: ${name}`);
      }
    }
  }

  for (const directory of ['devices', 'state']) {
    const entries = inspected.directories.get(directory)
      ?? await vaultDirectoryEntries(root, directory, errors);
    validateNamedJsonFiles(entries, directory, 'Device ID', errors);
  }

  // Hashing skips ignored files and can reuse a digest. Check the other files separately.
  const skillErrors = await inspectSmallSkillFiles(root, inspected.skills, checked);
  const allErrors = new Set([...inspected.errors, ...skillErrors, ...errors]);
  if (allErrors.size) throw Object.assign(validationError('Vault check', [...allErrors]), { registryStale });
  return { files: inspected.paths.length, skillNames, skillFiles, registry };
}

const RAW_CHANGES = ['--raw', '--no-abbrev', '--no-renames', '--diff-filter=d', '-z'];

function* changedBlobs(diff) {
  const entries = diff.split('\0');
  for (let i = 0; i + 1 < entries.length; i += 2) {
    // In both ordinary and combined raw diffs the last hash precedes the change type.
    yield { blob: entries[i].split(' ').at(-2), file: entries[i + 1] };
  }
}

async function* pendingFiles(root, head, upstream) {
  const paths = ['globals/assignments', 'plugins'];
  if (upstream) {
    const { stdout } = await git(['diff', ...RAW_CHANGES, `${upstream}...${head}`, '--', ...paths], root);
    yield* changedBlobs(stdout);
    return;
  }
  const { stdout } = await git(['ls-tree', '-r', '-z', head, '--', ...paths], root);
  for (const entry of stdout.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    yield { blob: entry.slice(0, tab).split(' ').at(-1), file: entry.slice(tab + 1) };
  }
}

async function checkPendingDocuments(root, head, upstream, revision, errors) {
  // Inspect every marketplace version being pushed, even if later removed.
  const { stdout } = await git([
    'log', '--full-history', '--format=', '--cc', ...RAW_CHANGES,
    '--root', revision, '--', 'plugins/claude/profiles/*.json', 'plugins/claude/state/*.json',
  ], root);
  const documents = [];
  for (const entry of changedBlobs(stdout)) documents.push({ ...entry, marketplace: true });
  // Only check reports and assignments this push introduces. An old bad report can stay upstream.
  for await (const { blob, file } of pendingFiles(root, head, upstream)) {
    const assignment = /^globals\/assignments\/[^/]+\.json$/.test(file);
    if (assignment || isPluginReportPath(file)) documents.push({ blob, file, assignment });
  }
  if (!documents.length) return;

  const profiles = [];
  await readGitBlobs(root, documents, ({ file, marketplace, assignment }, bytes) => {
    let document;
    try {
      document = JSON.parse(bytes.toString('utf8'));
    } catch {
      errors.push(`Invalid JSON: ${file}`);
      return;
    }
    if (marketplace && Object.values(document?.marketplaces ?? {}).some((source) => !isMarketplaceSource(source))) {
      errors.push(`Unsafe marketplace source in an unpushed commit: ${file}`);
    }
    if (assignment && document?.profile != null) {
      try {
        const profilePath = globalInstructionsVaultPath('', document.profile).split(path.sep).join('/');
        profiles.push({ file, profile: document.profile, profilePath });
      } catch (error) {
        errors.push(`${file}: ${error.message}`);
      }
    }
  });
  if (!profiles.length) return;

  // A rebase can replay new assignments after another device has already deleted a profile.
  const paths = [...new Set(profiles.map(({ profilePath }) => profilePath))];
  const available = new Set();
  for (let i = 0; i < paths.length; i += 128) {
    const { stdout } = await git([
      '--literal-pathspecs', 'ls-tree', '--name-only', '-z', head, '--', ...paths.slice(i, i + 128),
    ], root);
    for (const file of stdout.split('\0')) available.add(file);
  }
  for (const { file, profile, profilePath } of profiles) {
    if (!available.has(profilePath)) errors.push(`Instruction assignment ${file} refers to a missing profile: ${profile}`);
  }
}

export async function checkPendingGitHistory(vaultPath) {
  const root = path.resolve(vaultPath);
  if (!await isGitRepo(root)) return { commits: 0 };
  const { stdout: headOutput } = await git(['rev-parse', '--revs-only', 'HEAD'], root);
  const head = headOutput.trim();
  if (!head) return { commits: 0 };
  const upstream = await git(['rev-parse', '--verify', '--quiet', '@{u}'], root)
    .then(({ stdout }) => stdout.trim(), () => null);
  const revision = upstream ? `${upstream}..${head}` : head;
  const { stdout: countOutput } = await git(['rev-list', '--count', revision], root);
  const commits = Number(countOutput.trim());
  if (!commits) return { commits: 0, head };
  const inspector = addedLineInspector();
  await git([
    'log',
    '--full-history',
    '--format=',
    '--patch',
    '--cc',
    '--unified=0',
    '--no-color',
    '--no-textconv',
    '--text',
    ...(upstream ? [revision] : ['--root', revision]),
    '--',
    '.',
  ], root, { onStdout: inspector.write });
  const errors = inspector.end();
  await checkPendingDocuments(root, head, upstream, revision, errors);
  const clash = await newPathClash(root, head, upstream);
  if (clash) {
    errors.push(`${clash[0]} and ${clash[1]} have the same name on a Mac, which can keep only one of them. Rename or remove one, then try again.`);
  }
  if (errors.length) throw validationError('Pending Git history check', errors);
  return { commits, head };
}

export async function checkVaultForPush(vaultPath) {
  forgetContent();
  const vault = await checkVault(vaultPath);
  const history = await checkPendingGitHistory(vaultPath);
  return { ...vault, pendingCommits: history.commits, head: history.head };
}
