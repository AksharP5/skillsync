import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { cliEnv, runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { globalInstructionProviderPaths } from '../src/core/instructions.js';
import { ensureVault } from '../src/core/registry.js';
import {
  cloneUrlForSource,
  discoverSkillFolders,
  importSourceForAgent,
  isRemoteSkillSource,
  selectDiscoveredSkills,
  splitSourceRef,
  supportedImportSources,
} from '../src/core/source.js';

test('resolves supported local agent import sources', () => {
  assert.deepEqual(supportedImportSources(), ['hermes', 'codex', 'opencode']);
  assert.deepEqual(importSourceForAgent('hermes'), {
    name: 'hermes',
    label: 'Hermes',
    root: '~/.hermes/skills',
  });
  assert.deepEqual(importSourceForAgent('codex'), {
    name: 'codex',
    label: 'Codex',
    root: '~/.codex/skills',
  });
  assert.deepEqual(importSourceForAgent('opencode', {}), {
    name: 'opencode',
    label: 'OpenCode',
    root: '~/.config/opencode/skills',
  });
  assert.throws(() => importSourceForAgent('cursor'), /Usage: skillsync import hermes\|codex\|opencode/);
});

test('OpenCode skill and instruction paths follow absolute XDG config paths and ignore invalid overrides', () => {
  const configHome = path.resolve('custom config');
  const opencodeInstructions = (env) => globalInstructionProviderPaths(env)
    .find(({ provider }) => provider === 'opencode').path;
  assert.equal(importSourceForAgent('OpenCode', { XDG_CONFIG_HOME: configHome }).root,
    path.join(configHome, 'opencode', 'skills'));
  assert.equal(opencodeInstructions({ XDG_CONFIG_HOME: configHome }), path.join(configHome, 'opencode', 'AGENTS.md'));
  for (const value of ['', 'relative/config']) {
    assert.equal(importSourceForAgent('opencode', { XDG_CONFIG_HOME: value }).root,
      '~/.config/opencode/skills');
    assert.equal(opencodeInstructions({ XDG_CONFIG_HOME: value }), '~/.config/opencode/AGENTS.md');
  }
  assert.equal(importSourceForAgent('codex', { XDG_CONFIG_HOME: configHome }).root, '~/.codex/skills');
});

test('import looks for Codex skills in CODEX_HOME', async (t) => {
  const home = await tempDir(t, 'skillsync-codex-home-');
  const vaultPath = path.join(home, 'vault');
  await initGitVault(vaultPath, path.join(home, 'remote.git'));
  await ensureVault(vaultPath);
  await writeCliConfig(home, vaultPath, 'local');
  const codexHome = path.join(home, 'work', 'codex');
  await makeSkill(path.join(codexHome, 'skills'), 'work-skill');
  await makeSkill(path.join(home, '.codex', 'skills'), 'old-profile');
  await publishGitVault(vaultPath, path.join(home, 'remote.git'), 'seed');
  await runCli(home, ['import', 'codex'], { env: cliEnv(home, { CODEX_HOME: codexHome }) });
  assert.deepEqual(await readdir(path.join(vaultPath, 'skills')), ['work-skill']);
  assert.equal(importSourceForAgent('codex', { CODEX_HOME: path.join(homedir(), '.codex') }).root, '~/.codex/skills');
});

test('repository shorthand expands to HTTPS and explicit Git transports keep their URLs', () => {
  for (const repository of ['team/skill', 'example-org/Demo_2.0']) {
    for (const input of [repository, `https://github.com/${repository}`, `git@github.com:${repository}.git`]) {
      for (const ref of [undefined, 'main', 'release/v1.2', 'bug#42']) {
        const source = ref ? `${input}#${ref}` : input;
        assert.equal(isRemoteSkillSource(source), true);
        assert.deepEqual(splitSourceRef(source), { source: input, ref });
        assert.deepEqual(cloneUrlForSource(source), {
          cloneUrl: input === repository ? `https://github.com/${repository}.git` : input, ref,
        });
      }
    }
    assert.deepEqual(cloneUrlForSource(`${repository}.git#fix#42`), {
      cloneUrl: `https://github.com/${repository}.git`, ref: 'fix#42',
    });
    assert.equal(isRemoteSkillSource(`./${repository}`), false);
  }
});

test('scp sources retain literal hashes in custom repository paths and in branch names', () => {
  for (const [source, ref] of [
    ['git@internal:repos/tools#v2.git', 'main'],
    ['git@internal:repos/tools#v2.git', 'fix#42'],
    ['git@internal:tools.git', 'fix#42'],
    ['git@internal:repos/tools#v2', 'main'],
  ]) assert.deepEqual(splitSourceRef(`${source}#${ref}`), { source, ref });
});

test('discovers skill folders and respects root SKILL.md stopping behavior', async () => {
  const root = await tempDir();
  await writeFile(path.join(root, 'SKILL.md'), '# Root skill\n');
  await makeSkill(root, 'nested', '# Nested\n');

  const shallow = await discoverSkillFolders(root);
  assert.deepEqual(shallow.map((skill) => skill.relative), ['.']);

  const full = await discoverSkillFolders(root, { fullDepth: true });
  assert.deepEqual(full.map((skill) => skill.relative).sort(), ['.', 'nested']);
});

test('requesting skills by folder, declared name or both selects each matching path once', async () => {
  const root = await tempDir();
  await makeSkill(root, 'alpha', '---\nname: first\n---\n');
  await makeSkill(root, 'beta', '---\nname: second\n---\n');
  const skills = await discoverSkillFolders(root);
  for (const first of [[], ['alpha'], ['first'], ['first', 'alpha']]) {
    for (const second of [[], ['beta'], ['second'], ['second', 'beta']]) {
      const wanted = [...first, ...second];
      const expected = !wanted.length ? ['first', 'second']
        : [...(first.length ? ['first'] : []), ...(second.length ? ['second'] : [])];
      for (const names of [wanted, [...wanted].reverse(), [...wanted, ...wanted]]) {
        assert.deepEqual(selectDiscoveredSkills(skills, names).map((skill) => skill.name), expected);
        assert.throws(() => selectDiscoveredSkills(skills, [...names, 'absent']), /Skill not found in source: absent/);
      }
    }
  }
});

test('source discovery treats a missing agent directory as empty', async () => {
  const root = await tempDir();
  assert.deepEqual(await discoverSkillFolders(path.join(root, 'not-installed')), []);
});

test('source discovery rejects unreadable containers instead of returning partial results', {
  skip: !process.getuid || process.getuid() === 0,
}, async () => {
  const root = await tempDir();
  await makeSkill(root, 'readable');
  const restricted = path.join(root, 'restricted');
  await makeSkill(restricted, 'hidden');
  await chmod(restricted, 0o111);
  try {
    await assert.rejects(discoverSkillFolders(root), { code: 'EACCES', path: restricted });
  } finally {
    await chmod(restricted, 0o700);
  }
});

test('discovery preserves frontmatter names and nested folder defaults', async () => {
  const root = await tempDir();
  const body = 'name: body-text\n'.repeat(5000);
  await writeFile(path.join(root, 'SKILL.md'), '---\r\nname: declared-root\r\n---\r\n' + body);
  await makeSkill(root, 'nested-default');
  await makeSkill(root, 'unfinished', '---\n' + '\n'.repeat(65_536) + body);
  const description = 'é'.repeat(35_000);
  await makeSkill(root, 'nested-folder', `---\ndescription: ${description}\nname: declared-nested\n---\n# Nested\n`);

  const found = await discoverSkillFolders(root, { fullDepth: true });
  assert.deepEqual(found.map(({ name, relative }) => ({ name, relative })), [
    { name: 'declared-nested', relative: 'nested-folder' },
    { name: 'declared-root', relative: '.' },
    { name: 'nested-default', relative: 'nested-default' },
    { name: 'unfinished', relative: 'unfinished' },
  ]);
});
