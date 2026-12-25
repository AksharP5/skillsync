import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expandHome, readSkillName, xdgConfigHome } from './fs.js';
import { git } from './git.js';
import { vendorOfFolder } from './vendor.js';

const OWNER_REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*(?:#.+)?$/;

const IMPORT_SOURCES = {
  hermes: { name: 'hermes', label: 'Hermes', root: '~/.hermes/skills' },
  codex: { name: 'codex', label: 'Codex', root: '~/.codex/skills' },
  opencode: { name: 'opencode', label: 'OpenCode', root: '~/.config/opencode/skills' },
};

export function supportedImportSources() {
  return Object.keys(IMPORT_SOURCES);
}

export function importSourceForAgent(source, env = process.env) {
  const normalized = source?.toLowerCase();
  if (!Object.hasOwn(IMPORT_SOURCES, normalized)) {
    throw new Error(`Usage: skillsync import ${supportedImportSources().join('|')}`);
  }
  const importSource = IMPORT_SOURCES[normalized];
  if (normalized === 'codex' && env.CODEX_HOME && path.resolve(env.CODEX_HOME) !== expandHome('~/.codex')) {
    return { ...importSource, root: path.join(path.resolve(env.CODEX_HOME), 'skills') };
  }
  const configHome = xdgConfigHome(env);
  if (normalized === 'opencode' && configHome) {
    return { ...importSource, root: path.join(configHome, 'opencode', 'skills') };
  }
  return { ...importSource };
}

export function isRemoteSkillSource(source) {
  if (!source) return false;
  return /^(https?:\/\/|git@|ssh:\/\/)/.test(source) || OWNER_REPO.test(source);
}

export function splitSourceRef(rawSource) {
  // An scp-style path on a custom host can contain a literal # in the repository name, so look past its .git suffix.
  const customHost = /^git@(?!github\.com:)/i.test(rawSource);
  const suffixIndex = customHost ? rawSource.indexOf('.git#') : -1;
  const lastHash = customHost ? rawSource.lastIndexOf('#') : rawSource.indexOf('#');
  const hashIndex = suffixIndex === -1 ? lastHash : suffixIndex + '.git'.length;
  if (hashIndex === -1) return { source: rawSource, ref: undefined };
  return {
    source: rawSource.slice(0, hashIndex),
    ref: rawSource.slice(hashIndex + 1) || undefined,
  };
}

export function cloneUrlForSource(rawSource) {
  const { source, ref } = splitSourceRef(rawSource);
  let cloneUrl = source;
  if (OWNER_REPO.test(source)) cloneUrl = `https://github.com/${source.replace(/\.git$/, '')}.git`;
  return { cloneUrl, ref };
}

export async function cloneSkillSource(rawSource) {
  const { cloneUrl, ref } = cloneUrlForSource(rawSource);
  const name = path.basename(cloneUrl.replace(/^git@[^:]+:/, '')).replace(/\.git$/, '');
  if (!name || name === '.' || name === '..') throw new Error('Git source must include a repository name');
  const temporary = await mkdtemp(path.join(tmpdir(), 'skillsync-source-'));
  const dir = path.join(temporary, name);
  const args = ['clone', '--depth', '1'];
  if (ref) args.push('--branch', ref);
  args.push('--', cloneUrl, dir);
  try {
    await git(args);
    return {
      path: dir,
      cleanup: () => rm(temporary, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function discoverSkillFolders(root, { fullDepth = false, skipVendor = false } = {}) {
  const results = [];

  async function walk(dir, relative = '.') {
    const skillFile = await lstat(path.join(dir, 'SKILL.md')).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (skillFile?.isFile()) {
      const name = await readSkillName(dir);
      results.push({ name, path: dir, relative });
      if (!fullDepth) return;
    }

    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (skipVendor && relative !== '.' && vendorOfFolder(dir, entries)) return;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'SKILL.md') continue;
      await walk(path.join(dir, entry.name), relative === '.' ? entry.name : path.posix.join(relative, entry.name));
    }
  }

  await walk(root);
  return results.sort((a, b) => a.name.localeCompare(b.name) || a.relative.localeCompare(b.relative));
}

export function selectDiscoveredSkills(skills, wantedNames = []) {
  if (!wantedNames.length) return skills;
  const wanted = new Set(wantedNames);
  const matched = new Set();
  const selected = skills.filter((skill) => {
    const folder = path.basename(skill.path);
    if (!wanted.has(skill.name) && !wanted.has(folder)) return false;
    matched.add(skill.name);
    matched.add(folder);
    return true;
  });
  const missing = wantedNames.filter((name) => !matched.has(name));
  if (missing.length) throw new Error(`Skill not found in source: ${missing.join(', ')}`);
  return selected;
}
