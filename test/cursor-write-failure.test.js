import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  applyGlobalInstructions,
  globalInstructionsVaultPath,
  importGlobalInstructionsProfile,
} from '../src/core/instructions.js';
import { assertPartialInstructionWriteFails } from '../test-support/instruction-write-failure.js';

test('a failed Cursor refresh preserves the complete rule until retry succeeds', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-cursor-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'worker' };
  const codex = path.join(root, 'AGENTS.md');
  const cursor = path.join(root, 'rules', 'skillsync.mdc');
  await writeFile(codex, '# Complete original instructions\n');
  await importGlobalInstructionsProfile({
    ...options,
    profile: 'shared',
    sourcePath: codex,
    targetPaths: [codex, cursor],
  });
  const original = await readFile(cursor);
  const link = await readlink(cursor);
  const generatedDirectory = path.dirname(await realpath(cursor));
  const entries = await readdir(generatedDirectory);
  const canonical = globalInstructionsVaultPath(options.vaultPath, 'shared');
  const content = '# Complete updated instructions\nDo not omit the final instruction.\n';
  await writeFile(canonical, content);

  const expected = `---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n${content}`;
  const matchesRuleWrite = async (file) => await realpath(path.dirname(file)) === generatedDirectory;
  const apply = () => applyGlobalInstructions(options);
  for (const writeLimit of [0, 7, Buffer.byteLength(expected) - 1]) {
    await assertPartialInstructionWriteFails(t, matchesRuleWrite, apply, writeLimit);
    assert.equal((await lstat(cursor)).isSymbolicLink(), true);
    assert.equal(await readlink(cursor), link);
    assert.deepEqual(await readFile(cursor), original);
    assert.equal(await readFile(codex, 'utf8'), content);
    assert.equal(await readFile(canonical, 'utf8'), content);
    assert.deepEqual(await readdir(generatedDirectory), entries);
  }

  await apply();

  assert.equal(await readFile(cursor, 'utf8'), expected);
  assert.equal(await readlink(cursor), link);
  assert.deepEqual(await readdir(generatedDirectory), entries);
});
