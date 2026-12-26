import { chmod, copyFile, link, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { assertSafePathSegment, ensureDir, pathInfo, readJson } from './fs.js';
import { loadRegistry } from './registry.js';

const GROUPS_CONFIG_FILE = 'groups.json';

const DEFAULT_PACKS = {
  hyperframes: {
    title: 'HyperFrames video + motion',
    description: 'HyperFrames generation, animation, keyframes, media, registry, and product-video workflows.',
    skills: [
      'hyperframes',
      'hyperframes-core',
      'hyperframes-cli',
      'hyperframes-animation',
      'hyperframes-keyframes',
      'hyperframes-media',
      'hyperframes-creative',
      'hyperframes-registry',
      'hyperframes-keyframe-promo-motion',
      'motion-graphics',
      'media-use',
      'product-launch-video',
      'website-to-video',
      'video-use-hyperframes',
      'bog-hyperframes',
      'launch-product-video-hyperframes',
    ],
  },
  engineering: {
    title: 'Engineering + code quality',
    description: 'Language guardrails, debugging, code review, repo operations, and software delivery.',
    skills: [
      'typescript',
      'python',
      'rust',
      'golang',
      'debugging-workflows',
      'github-operations',
      'codebase-inspection',
      'test-driven-development',
      'requesting-code-review',
      'github-code-review',
      'github-issues',
      'github-pr-workflow',
      'github-repo-management',
      'npm-release-publishing',
    ],
  },
  hermes: {
    title: 'Hermes + agent operations',
    description: 'Hermes configuration, skill management, agent orchestration, kanban, and gateway workflows.',
    skills: [
      'hermes-agent',
      'hermes-agent-development',
      'hermes-agent-skill-authoring',
      'ai-agent-skill-management',
      'agent-skill-vault-sync',
      'kanban-workflows',
      'kanban-codex-lane',
      'kanban-orchestrator',
      'kanban-worker',
      'subagent-driven-development',
      'claude-code',
      'codex',
      'opencode',
    ],
  },
  apple: {
    title: 'Apple platforms',
    description: 'Apple automation, Swift, SwiftUI, and macOS/iMessage workflows.',
    skills: [
      'apple-platform-automation',
      'apple-notes',
      'apple-reminders',
      'swift-concurrency-expert',
      'swiftui-performance-audit',
      'swiftui-view-refactor',
      'macos-computer-use',
      'imessage',
    ],
  },
  content: {
    title: 'Content + creator workflows',
    description: 'Short-form, YouTube, social, media, music, writing, and product/content production workflows.',
    skills: [
      'youtube-content',
      'youtube-growth-bogxd',
      'media-and-platform-operations',
      'product-video-production',
      'social-reel-motion-adaptation',
      'creative-content-production',
      'motion-reference-analysis',
      'faceless-explainer',
      'embedded-captions',
      'talking-head-recut',
      'music-to-video',
      'pr-to-video',
      'songwriting-and-ai-music',
      'gif-search',
      'audiocraft',
    ],
  },
  design: {
    title: 'Design + visual artifacts',
    description: 'Frontend taste, diagrams, sketches, illustrations, presentations, and visual design systems.',
    skills: [
      'frontend-design',
      'design-taste-frontend',
      'browser-visual-artifacts',
      'architecture-diagram',
      'excalidraw',
      'excalidraw-diagrams',
      'ascii-art',
      'ascii-video',
      'pixel-art',
      'paper-deck-style',
      'powerpoint',
      'design-md',
      'popular-web-designs',
    ],
  },
};

const DEFAULT_SOURCE_LABELS = {
  curated: 'Mine / curated',
  generated: 'Generated / experimental',
  bundled: 'Bundled / default',
  third_party: 'Third-party / imported',
  unknown: 'Unclassified',
};

export async function generateGroups({ vaultPath, write = true } = {}) {
  const registry = await loadRegistry(vaultPath);
  const skillNames = Object.keys(registry.skills).sort();
  const available = new Set(skillNames);
  const config = await loadGroupsConfig(vaultPath);
  const packs = normalizePacks(config.packs ?? DEFAULT_PACKS, available);
  const sourceMap = buildSourceMap(config.sources ?? {}, packs, skillNames);
  const categories = buildCategories({ configuredCategories: config.categories ?? {}, packs, skillNames, available });
  const docs = buildDocs({ skillNames, packs, sourceMap, categories });

  if (write) {
    await writeGroupFiles(vaultPath, docs, packs);
  }

  return {
    skillCount: skillNames.length,
    packCount: Object.keys(packs).length,
    sourceCounts: docs.sourceCounts,
    files: docs.files,
  };
}

export async function loadGroupsConfig(vaultPath) {
  const configPath = path.join(vaultPath, GROUPS_CONFIG_FILE);
  if (!await pathInfo(configPath)) return {};
  try {
    const value = await readJson(configPath);
    const object = (candidate) => candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate);
    if (!object(value)) throw new Error('Group configuration must be an object');
    if (value.packs !== undefined) {
      if (!object(value.packs)) throw new Error('packs must be an object keyed by pack name');
      for (const [name, pack] of Object.entries(value.packs)) {
        assertSafePathSegment(name, 'Pack name');
        if (!Array.isArray(pack) && !object(pack)) {
          throw new Error(`Pack ${name} must be a skill array or an object`);
        }
        const skills = Array.isArray(pack) ? pack : pack.skills;
        if (!isSkillList(skills)) {
          throw new Error(`Skills for pack ${name} must be an array of names`);
        }
        for (const field of ['title', 'description']) {
          if (pack[field] !== undefined && typeof pack[field] !== 'string') {
            throw new Error(`Pack ${name} ${field} must be a string`);
          }
        }
      }
    }
    for (const field of ['sources', 'categories']) {
      const groups = value[field];
      if (groups === undefined) continue;
      if (!object(groups)) throw new Error(`${field} must be an object keyed by group name`);
      for (const [name, skills] of Object.entries(groups)) {
        if (!isSkillList(skills)) throw new Error(`${field}.${name} must be an array of skill names`);
      }
    }
    return value;
  } catch (error) {
    throw new Error(`Cannot read group configuration at ${configPath}: ${error.message}`, { cause: error });
  }
}

function isSkillList(value) {
  return Array.isArray(value) && value.every((name) => typeof name === 'string');
}

function registeredSkillNames(names, available) {
  return [...new Set(names.filter((name) => available.has(name)))].sort();
}

function normalizePacks(packConfig, available) {
  const packs = Object.create(null);
  for (const [packName, raw] of Object.entries(packConfig)) {
    const pack = Array.isArray(raw) ? { skills: raw } : raw;
    const skills = registeredSkillNames(pack.skills, available);
    if (!skills.length) continue;
    packs[packName] = {
      name: packName,
      title: pack.title || titleCase(packName),
      description: pack.description || '',
      skills,
    };
  }
  return packs;
}

function buildSourceMap(sourceConfig, packs, skillNames) {
  const sources = new Map(skillNames.map((name) => [name, 'unknown']));
  // Apply the built-in defaults before the explicit overrides in groups.json.
  for (const name of packs.hyperframes?.skills || []) {
    if (name.includes('hyperframes') || name === 'motion-graphics' || name === 'product-launch-video' || name === 'website-to-video') {
      sources.set(name, 'curated');
    }
  }

  for (const [source, names] of Object.entries(sourceConfig)) {
    const normalized = normalizeSource(source);
    for (const name of names) {
      if (sources.has(name)) sources.set(name, normalized);
    }
  }

  return sources;
}

function normalizeSource(source) {
  if (source === 'user' || source === 'mine' || source === 'personal') return 'curated';
  if (source === 'third-party') return 'third_party';
  return ['curated', 'generated', 'bundled', 'third_party', 'unknown'].includes(source) ? source : 'unknown';
}

function buildCategories({ configuredCategories, packs, skillNames, available }) {
  const categories = Object.create(null);
  for (const [category, names] of Object.entries(configuredCategories)) {
    categories[category] = registeredSkillNames(names, available);
  }
  for (const [packName, pack] of Object.entries(packs)) {
    if (!categories[packName]) categories[packName] = pack.skills;
  }
  const assigned = new Set(Object.values(categories).flat());
  const ungrouped = skillNames.filter((name) => !assigned.has(name));
  if (ungrouped.length) categories.ungrouped = [...(categories.ungrouped || []), ...ungrouped].sort();
  return categories;
}

function compareCodeUnits(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function buildDocs({ skillNames, packs, sourceMap, categories }) {
  const now = new Date().toISOString();
  const files = ['README.md', 'GROUPS.md'];
  const readme = [
    '# skills',
    '',
    'Private AI agent skills vault managed by SkillSync.',
    '',
    `- Skills in vault: **${skillNames.length}**`,
    `- Packs: **${Object.keys(packs).length}**`,
    '- `skills/` contains skill folders.',
    '- `packs/` contains generated installable pack manifests.',
    '- `groups/` contains generated visual group pages.',
    '- `registry.json` is generated by SkillSync.',
    '- `devices/` contains desired skill assignments for each device.',
    '- `state/` contains each device\'s reported targets and inventory.',
    '',
    'Start here: **[GROUPS.md](GROUPS.md)**',
    '',
    'Do not store secrets in skills.',
    '',
  ].join('\n');

  const groups = [];
  groups.push('# Skill groups');
  groups.push('');
  groups.push('Generated by `skillsync groups`. Edit `groups.json` to override sources, packs, or categories; do not hand-edit generated `packs/*.json` / `groups/*.md`.');
  groups.push('');
  groups.push(`Last generated: ${now}`);
  groups.push('');

  groups.push('## Sources');
  groups.push('');
  const sourceBuckets = bucketBySource(sourceMap);
  for (const source of ['curated', 'generated', 'third_party', 'bundled', 'unknown']) {
    const names = sourceBuckets[source] || [];
    if (!names.length) continue;
    groups.push(`### ${DEFAULT_SOURCE_LABELS[source]} (${names.length})`);
    groups.push('');
    groups.push(skillList(names));
    groups.push('');
  }

  groups.push('## Packs');
  groups.push('');
  const sortedPacks = Object.values(packs).sort((a, b) => (
    compareCodeUnits(a.title, b.title) || compareCodeUnits(a.name, b.name)
  ));
  for (const pack of sortedPacks) {
    files.push(`packs/${pack.name}.json`, `groups/${pack.name}.md`);
    groups.push(`### [${linkText(pack.title)}](groups/${linkSegment(pack.name)}.md) (${pack.skills.length})`);
    groups.push('');
    if (pack.description) groups.push(`${pack.description}\n`);
    groups.push(skillList(pack.skills));
    groups.push('');
  }

  groups.push('## All groups / categories');
  groups.push('');
  for (const category of Object.keys(categories).sort()) {
    const names = categories[category];
    const title = titleCase(category)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
    groups.push(`<details><summary>${title} (${names.length})</summary>`);
    groups.push('');
    groups.push(skillList(names));
    groups.push('');
    groups.push('</details>');
    groups.push('');
  }

  return {
    readme,
    groups: `${groups.join('\n')}\n`,
    generatedAt: now,
    packPages: Object.fromEntries(Object.values(packs).map((pack) => [pack.name, packPage(pack)])),
    packJson: Object.fromEntries(Object.values(packs).map((pack) => [pack.name, {
      name: pack.name,
      title: pack.title,
      description: pack.description,
      skills: pack.skills,
      generated_by: 'skillsync groups',
      generated_at: now,
    }])),
    files,
    sourceCounts: Object.fromEntries(Object.entries(sourceBuckets).map(([source, names]) => [source, names.length])),
  };
}

export async function checkExistingPackOutputs(vaultPath) {
  for (const [folder, extension] of [['packs', '.json'], ['groups', '.md']]) {
    const directory = path.join(vaultPath, folder);
    const names = await readdir(directory).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    await inspectPackOutputs(directory, names.filter((name) => name.endsWith(extension)));
  }
}

async function inspectPackOutputs(directory, filenames) {
  const existing = new Map();
  const missing = [];
  for (const filename of filenames) {
    const info = await pathInfo(path.join(directory, filename), { bigint: true });
    if (!info) {
      missing.push(filename);
      continue;
    }
    if (!info.isFile()) {
      throw new Error(`Pack output is not a regular file: ${path.join(directory, filename)}. Move or remove it and retry.`);
    }
    const identity = `${info.dev}:${info.ino}`;
    const previous = existing.get(identity);
    if (previous) {
      throw new Error(`Pack outputs ${JSON.stringify(previous)} and ${JSON.stringify(filename)} alias in ${directory}`);
    }
    existing.set(identity, filename);
  }
  return { existing, missing };
}

async function assertDistinctPackOutputs(directory, filenames) {
  if (!filenames.length) return;
  const listedNames = new Set((await readdir(directory)).map((name) => name.normalize('NFC')));
  const { existing, missing } = await inspectPackOutputs(directory, filenames);
  for (const filename of existing.values()) {
    if (!listedNames.has(filename.toWellFormed().normalize('NFC'))) {
      throw new Error(`Pack output ${JSON.stringify(filename)} aliases an existing filename in ${directory}. Rename the existing file to the configured spelling first.`);
    }
  }
  // Missing names cannot alias a name already found above. When two are missing,
  // check their native lookup in a child of the same output directory.
  if (missing.length < 2) return;
  const probe = await mkdtemp(path.join(directory, '.skillsync-pack-names-'));
  try {
    await writeFile(path.join(probe, '.gitignore'), '*\n', { flag: 'wx' });
    const parentCaseAlias = await pathInfo(path.join(directory, path.basename(probe).toUpperCase()));
    const probeCaseAlias = await pathInfo(path.join(probe, '.GITIGNORE'));
    if (Boolean(parentCaseAlias) !== Boolean(probeCaseAlias)) {
      throw new Error(`Cannot verify pack outputs in ${directory}: temporary subdirectory has different filename case rules`);
    }
    for (const filename of missing) {
      try {
        await writeFile(path.join(probe, filename), '', { flag: 'wx' });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw new Error(`Pack output ${JSON.stringify(filename)} aliases another pack output in ${directory}`, { cause: error });
      }
    }
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

async function writeGroupFiles(vaultPath, docs, packs) {
  const packNames = Object.keys(packs);
  const packsPath = path.join(vaultPath, 'packs');
  const groupsPath = path.join(vaultPath, 'groups');
  await ensureDir(packsPath);
  await ensureDir(groupsPath);
  await assertDistinctPackOutputs(packsPath, packNames.map((name) => `${name}.json`));
  await assertDistinctPackOutputs(groupsPath, packNames.map((name) => `${name}.md`));

  const changes = [];
  await planGeneratedFile(changes, path.join(vaultPath, 'README.md'), docs.readme);
  await planGeneratedFile(changes, path.join(vaultPath, 'GROUPS.md'), docs.groups, {
    marker: '\nLast generated: ', generatedAt: docs.generatedAt,
  });
  for (const packName of packNames) {
    const json = `${JSON.stringify(docs.packJson[packName], null, 2)}\n`;
    await planGeneratedFile(changes, path.join(packsPath, `${packName}.json`), json, {
      marker: '\n  "generated_at": "', generatedAt: docs.generatedAt,
    });
    await planGeneratedFile(changes, path.join(groupsPath, `${packName}.md`), docs.packPages[packName]);
  }
  await planObsoletePacks(changes, vaultPath, packs);
  await publishGroupFiles(changes);
}

async function planGeneratedFile(changes, filePath, text, { marker, generatedAt } = {}) {
  const contents = Buffer.from(text);
  const info = await pathInfo(filePath);
  // A same-format timestamp has the same length. Avoid reading larger or non-regular files.
  if (info?.isFile() && info.size === contents.length) {
    const previous = await readFile(filePath).catch((error) => {
      if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return null;
      throw error;
    });
    if (previous?.equals(contents) || (previous && marker && sameDatedContent(previous, contents, marker, generatedAt))) return;
  }
  if (info && !info.isFile()) throw new Error(`Group output is not a regular file: ${filePath}`);
  changes.push({ filePath, contents, info });
}

// Prepare each replacement and backup on the output's filesystem before publishing any of them.
async function publishGroupFiles(changes) {
  const directories = new Map();
  const published = [];
  try {
    for (const [index, change] of changes.entries()) {
      const { filePath, contents, info } = change;
      const parent = path.dirname(filePath);
      if (!directories.has(parent)) {
        const directory = await mkdtemp(path.join(parent, '.skillsync-groups-'));
        directories.set(parent, directory);
        await writeFile(path.join(directory, '.gitignore'), '*\n');
      }
      const directory = directories.get(parent);
      if (info) {
        change.backup = path.join(directory, `${index}.old`);
        await link(filePath, change.backup).catch(async (error) => {
          if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK'].includes(error.code)) throw error;
          await copyFile(filePath, change.backup);
        });
      }
      if (contents) {
        change.next = path.join(directory, `${index}.new`);
        await writeFile(change.next, contents);
        if (info) await chmod(change.next, info.mode & 0o777);
      }
    }
    for (const change of changes) {
      if (change.next) await rename(change.next, change.filePath);
      else await unlink(change.filePath);
      published.push(change);
    }
  } catch (error) {
    const failures = [];
    for (const { filePath, backup } of published.reverse()) {
      try {
        if (backup) await rename(backup, filePath);
        else await unlink(filePath);
      } catch (failure) {
        if (backup) directories.delete(path.dirname(filePath));
        failures.push(failure);
      }
    }
    if (failures.length) {
      throw new AggregateError([error, ...failures], `${error.message}\nRollback failed: ${failures.map((e) => e.message).join('\n')}`);
    }
    throw error;
  } finally {
    for (const directory of directories.values()) await rm(directory, { recursive: true, force: true });
  }
}

function sameDatedContent(previous, contents, marker, generatedAt) {
  const start = contents.indexOf(marker) + Buffer.byteLength(marker);
  const end = start + generatedAt.length;
  if (!previous.subarray(0, start).equals(contents.subarray(0, start))
    || !previous.subarray(end).equals(contents.subarray(end))) return false;
  const date = previous.subarray(start, end).toString('utf8');
  const time = Date.parse(date);
  return Number.isFinite(time) && new Date(time).toISOString() === date;
}

async function planObsoletePacks(changes, vaultPath, packs) {
  const packsPath = path.join(vaultPath, 'packs');
  const entries = await readdir(packsPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const packName = entry.name.slice(0, -'.json'.length);
    if (Object.hasOwn(packs, packName)) continue;

    const manifestPath = path.join(packsPath, entry.name);
    const pack = await readJson(manifestPath).catch((error) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    if (pack?.generated_by !== 'skillsync groups'
      || pack.name !== packName
      || !isSkillList(pack.skills)) continue;

    const pagePath = path.join(vaultPath, 'groups', `${packName}.md`);
    const page = await pathInfo(pagePath);
    // Group pages have no ownership marker, so preserve anything the user changed.
    if (page?.isFile()) {
      const contents = await readFile(pagePath);
      if (contents.equals(Buffer.from(packPage(pack)))
        || contents.equals(Buffer.from(packPage(pack, true)))) changes.push({ filePath: pagePath, info: page });
    }
    changes.push({ filePath: manifestPath, info: entry });
  }
}

function packPage(pack, legacy = false) {
  const shellName = legacy || /^[A-Za-z0-9_.-]+$/.test(pack.name) ? pack.name
    : "$'" + pack.name.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n').replaceAll('\r', '\\r') + "'";
  const installArgs = !legacy && pack.name.startsWith('-')
    ? `--target codex -- ${shellName}`
    : `${shellName} --target codex`;
  return [
    `# ${pack.title}`,
    '',
    pack.description || '',
    '',
    `Skills: **${pack.skills.length}**`,
    '',
    '```bash',
    `skillsync pack install ${installArgs}`,
    '```',
    '',
    skillList(pack.skills, '../skills', legacy),
    '',
  ].join('\n');
}

function bucketBySource(sourceMap) {
  const buckets = {};
  for (const [name, source] of sourceMap) {
    if (!buckets[source]) buckets[source] = [];
    buckets[source].push(name);
  }
  return buckets;
}

function linkText(text) {
  return String(text).replace(/[\\\[\]`*_~&<>]/g, '\\$&').replace(/[\r\n]+/g, ' ');
}

function linkSegment(name) {
  return encodeURIComponent(name.toWellFormed()).replaceAll('(', '%28').replaceAll(')', '%29');
}

function skillList(names, skillsPrefix = 'skills', legacyLinks = false) {
  if (!names.length) return '_None._';
  return names.map((name) => legacyLinks
    ? `- [${name}](${skillsPrefix}/${name}/SKILL.md)`
    : `- [${linkText(name)}](${skillsPrefix}/${linkSegment(name)}/SKILL.md)`).join('\n');
}

function titleCase(value) {
  return String(value)
    .replace(/[-_]+/g, ' ')
    .replace(/([\p{Letter}\p{Number}])[\p{Letter}\p{Mark}\p{Number}]*/gu,
      (word, initial) => initial.toUpperCase() + word.slice(initial.length));
}
