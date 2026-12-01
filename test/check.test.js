import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkSkillFolder, checkVault } from '../src/core/check.js';
import { ensureDir } from '../src/core/fs.js';
import { ensureVault } from '../src/core/registry.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';

test('vault checks distinguish manifests in directories skipped by the tree walk', async (t) => {
  const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-check-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  await ensureVault(vaultPath);
  await ensureDir(path.join(vaultPath, 'skills', '.git'));
  const manifest = path.join(vaultPath, 'skills', '.git', 'SKILL.md');
  const nestedGit = '- Nested Git metadata is not allowed: skills/.git';
  const missingManifest = '- Skill folder must contain a regular SKILL.md file: skills/.git';
  const invalidRegistry = '- Registry entry is missing or invalid: .git';

  const rejectsWith = (...errors) => assert.rejects(checkVault(vaultPath), {
    code: 'SKILLSYNC_CHECK_FAILED',
    message: ['Vault check failed:', ...errors].join('\n'),
  });
  await rejectsWith(nestedGit, missingManifest, invalidRegistry);
  await writeFile(manifest, '# Nested metadata\n');
  await rejectsWith(nestedGit, invalidRegistry);
});

test('JSON checks report secrets and invalid syntax from the same file', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'skillsync-json-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'SKILL.md'), '# Demo\n');
  const token = `ghp_${'a'.repeat(25)}`;
  for (const content of [JSON.stringify({ token }), `{"token":"${token}"`]) {
    await writeFile(path.join(directory, 'settings.json'), `${' '.repeat(65536)}${content}`);
    await assert.rejects(() => checkSkillFolder(directory), (error) => {
      assert.match(error.message, /Possible GitHub token: settings\.json/);
      assert.equal(error.message.includes('Invalid JSON: settings.json'), !content.endsWith('}'));
      assert.equal(error.message.includes(token), false);
      return true;
    });
  }
  const settings = path.join(directory, 'settings.json');
  await writeFile(settings, '{"safe":true}');
  let reads = 0;
  const { createReadStream } = fs;
  const stream = t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (file === settings) reads++;
    return createReadStream(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const report = await scopedMock(t, 'readFile', (readFile, file, ...args) => {
      if (file === settings) reads++;
      return readFile(file, ...args);
    }, () => checkSkillFolder(directory));
    assert.deepEqual(report, { files: 2 });
    assert.ok(reads <= 1, `Read settings.json ${reads} times during the skill check`);
  } finally {
    stream.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const [filename, expected] of [
  ['registry.json', /registry\.json has an unsupported shape/],
  ['vault.json', /vault\.json has an unsupported shape/],
]) {
  test(`vault checks reject invalid ${filename} roots`, async (t) => {
    const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-check-'));
    t.after(() => rm(vaultPath, { recursive: true, force: true }));
    await ensureVault(vaultPath);
    await checkVault(vaultPath);

    for (const invalid of [null, false, 0, '', [], {}]) {
      await writeFile(path.join(vaultPath, filename), JSON.stringify(invalid));

      await assert.rejects(() => checkVault(vaultPath), expected, JSON.stringify(invalid));
      if (filename === 'vault.json') {
        await assert.rejects(() => checkVault(vaultPath, { verifyRegistry: false }), expected, JSON.stringify(invalid));
      }
    }
  });
}

test('registry diagnostics distinguish invalid entries from absent folders by exact spelling', async (t) => {
  const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-registry-check-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  await ensureVault(vaultPath);
  const skills = path.join(vaultPath, 'skills');
  const composed = 'caf\u00e9';
  const decomposed = 'cafe\u0301';
  await mkdir(path.join(skills, 'broken'));
  await mkdir(path.join(skills, composed));
  await writeFile(path.join(skills, composed, 'SKILL.md'), '# A skill\n');
  // Filesystems can report a different Unicode spelling from the one used to create a directory.
  const actual = (await readdir(skills)).find((name) => name !== 'broken');
  assert.ok(actual === composed || actual === decomposed);
  const absent = actual === composed ? decomposed : composed;
  const registry = {
    version: 1,
    skills: {
      [absent]: { path: `skills/${absent}` },
      broken: { path: 'skills/unrelated' },
      'a-absent': { path: 'skills/a-absent' },
    },
  };
  await writeFile(path.join(vaultPath, 'registry.json'), JSON.stringify(registry));

  await assert.rejects(checkVault(vaultPath), {
    code: 'SKILLSYNC_CHECK_FAILED',
    message: [
      'Vault check failed:',
      '- Skill folder must contain a regular SKILL.md file: skills/broken',
      '- Registry entry is missing or invalid: broken',
      `- Registry entry is missing or invalid: ${actual}`,
      '- Registry entry has no skill folder: a-absent',
      `- Registry entry has no skill folder: ${absent}`,
    ].join('\n'),
  });
});
