import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git } from '../src/core/git.js';
import { deleteSkillFromVault } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

const skillFile = (vault, name, file = 'SKILL.md') => path.join(vault, 'skills', name, file);

async function twoDevices(t) {
  const root = await tempDir(t, 'skillsync-edit-conflict-');
  const [vaultPath, remote, other] = ['vault', 'remote.git', 'other'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  const { targetPath, options } = await seedAssignedTarget(root, {
    autoImport: false, skills: { alpha: '# alpha\n', beta: '# beta\n', gamma: '# gamma\n' },
  });
  await writeFile(skillFile(vaultPath, 'alpha', 'tool.md'), 'tool\n');
  await syncVault({ ...options, pull: false, pushChanges: false });
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', remote, other]);
  return { vaultPath, remote, other, targetPath, options };
}

const commitAll = async (vault, message) => {
  await git(['add', '-A'], vault);
  await git(['commit', '--quiet', '-m', message], vault);
};

for (const [state, prepare] of Object.entries({
  uncommitted: async ({ edit }) => edit(),
  committed: async ({ vaultPath, edit }) => { await edit(); await commitAll(vaultPath, 'mine'); },
  'spread over commits and the checkout': async ({ vaultPath, edit }) => {
    await writeFile(skillFile(vaultPath, 'alpha'), '# alpha, first try\n');
    await commitAll(vaultPath, 'first');
    await writeFile(skillFile(vaultPath, 'alpha', 'tool.md'), 'second commit\n');
    await commitAll(vaultPath, 'second');
    await edit();
  },
})) {
  test(`one conflicting skill does not stop the others from syncing (${state})`, async (t) => {
    const { vaultPath, remote, other, targetPath, options } = await twoDevices(t);
    await writeFile(skillFile(other, 'alpha'), '# alpha from the other device\n');
    await writeFile(skillFile(other, 'gamma'), '# gamma from the other device\n');
    await syncVault({ vaultPath: other });

    await writeFile(path.join(vaultPath, 'notes.md'), 'stashed by the user\n');
    await git(['stash', 'push', '--quiet', '--include-untracked', '-m', 'mine'], vaultPath);
    await prepare({
      vaultPath,
      edit: async () => {
        await writeFile(skillFile(vaultPath, 'alpha'), '# alpha edited here\n');
        await writeFile(skillFile(vaultPath, 'alpha', 'tool.md'), 'tool edited here\n');
        await writeFile(skillFile(vaultPath, 'alpha', 'added.md'), 'added here\n');
        await git(['add', '--', 'skills/alpha/added.md'], vaultPath);
        await writeFile(skillFile(vaultPath, 'alpha', 'new.md'), 'untracked\n');
        await writeFile(skillFile(vaultPath, 'beta'), '# beta edited here\n');
      },
    });

    const result = await syncVault(options);
    assert.equal(result.pushed, true);
    assert.deepEqual(result.undeleted, []);
    const [{ unit, savedPath }, ...more] = result.conflicts;
    assert.equal(unit, 'skills/alpha');
    assert.deepEqual(more, []);
    const read = (folder) => Promise.all(['SKILL.md', 'tool.md'].map((file) => readFile(path.join(folder, file), 'utf8')));
    assert.deepEqual((await readdir(savedPath)).sort(), ['SKILL.md', 'added.md', 'new.md', 'tool.md']);
    assert.deepEqual(await read(savedPath), ['# alpha edited here\n', 'tool edited here\n']);

    // The agent sees one device's whole skill, not a mixture.
    assert.deepEqual(await read(path.join(targetPath, 'alpha')), ['# alpha from the other device\n', 'tool\n']);
    for (const [name, content] of [['beta', '# beta edited here\n'], ['gamma', '# gamma from the other device\n']]) {
      assert.equal(await readFile(path.join(targetPath, name, 'SKILL.md'), 'utf8'), content);
      assert.equal((await git(['show', `main:skills/${name}/SKILL.md`], remote)).stdout, content);
    }
    assert.equal((await git(['status', '--porcelain', '--branch'], vaultPath)).stdout, '## main...origin/main\n');
    assert.equal((await git(['stash', 'list', '--format=%gs'], vaultPath)).stdout, 'On main: mine\n');

    // The reminder lasts until the saved copy is gone, and combining the versions syncs like any edit.
    assert.deepEqual((await syncVault(options)).conflicts, result.conflicts);
    await writeFile(skillFile(vaultPath, 'alpha'), '# alpha from both\n');
    await rm(savedPath, { recursive: true });
    const settled = await syncVault(options);
    assert.deepEqual(settled.conflicts, []);
    assert.equal((await git(['show', 'main:skills/alpha/SKILL.md'], remote)).stdout, '# alpha from both\n');
  });
}

test('agents never read conflict markers while an uncommitted edit is set aside', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  await writeFile(skillFile(other, 'alpha'), '# alpha from the other device\n');
  await syncVault({ vaultPath: other });
  await writeFile(skillFile(vaultPath, 'alpha'), '# alpha edited here\n');
  await writeFile(path.join(vaultPath, 'mine.md'), 'committed here\n');
  await git(['add', '--', 'mine.md'], vaultPath);
  await git(['commit', '--quiet', '-m', 'unpushed'], vaultPath);

  const seen = new Set();
  let done = false;
  const agent = (async () => {
    while (!done) seen.add(await readFile(skillFile(vaultPath, 'alpha'), 'utf8').catch(() => null));
  })();
  await syncVault(options);
  done = true;
  await agent;
  assert.ok(seen.has('# alpha edited here\n'));
  assert.deepEqual([...seen].filter((content) => content?.includes('<<<<<<<')), []);
});

for (const committed of [false, true]) {
  const how = committed ? 'a committed' : 'an uncommitted';
  test(`${how} edit to a skill deleted on another device is saved`, async (t) => {
    const { vaultPath, remote, other, targetPath, options } = await twoDevices(t);
    await deleteSkillFromVault({ vaultPath: other, skillName: 'alpha' });
    await syncVault({ vaultPath: other });
    await writeFile(skillFile(vaultPath, 'alpha', 'tool.md'), 'tool edited here\n');
    if (committed) await commitAll(vaultPath, 'mine');

    const { conflicts } = await syncVault(options);
    assert.deepEqual(conflicts.map(({ unit }) => unit), ['skills/alpha']);
    assert.equal(await readFile(path.join(conflicts[0].savedPath, 'tool.md'), 'utf8'), 'tool edited here\n');
    assert.equal(await readFile(path.join(conflicts[0].savedPath, 'SKILL.md'), 'utf8'), '# alpha\n');
    assert.deepEqual((await readdir(targetPath)).sort(), ['beta', 'gamma']);
    assert.equal((await git(['ls-tree', '--name-only', 'main:skills'], remote)).stdout, 'beta\ngamma\n');
  });

  test(`a skill with ${how} deletion here comes back whole when another device edited it`, async (t) => {
    const { vaultPath, remote, other, options } = await twoDevices(t);
    await writeFile(skillFile(other, 'alpha', 'tool.md'), 'tool from the other device\n');
    await syncVault({ vaultPath: other });
    await deleteSkillFromVault({ vaultPath, skillName: 'alpha' });
    if (committed) await commitAll(vaultPath, 'delete');

    const result = await syncVault(options);
    assert.deepEqual([result.undeleted, result.conflicts], [['skills/alpha'], []]);
    assert.equal(await readFile(skillFile(vaultPath, 'alpha'), 'utf8'), '# alpha\n');
    assert.equal((await git(['show', 'main:skills/alpha/tool.md'], remote)).stdout, 'tool from the other device\n');
    assert.deepEqual((await syncVault(options)).undeleted, []);
  });
}

test('two devices can add different skills with the same name', async (t) => {
  const { vaultPath, remote, other, options } = await twoDevices(t);
  for (const [vault, content] of [[other, '# theirs\n'], [vaultPath, '# ours\n']]) {
    await mkdir(path.join(vault, 'skills', 'delta'));
    await writeFile(skillFile(vault, 'delta'), content);
  }
  await syncVault({ vaultPath: other });
  const { conflicts: [saved] } = await syncVault(options);
  assert.equal(await readFile(path.join(saved.savedPath, 'SKILL.md'), 'utf8'), '# ours\n');
  assert.equal((await stat(path.dirname(path.dirname(saved.savedPath)))).mode & 0o777, 0o700);
  assert.equal((await git(['show', 'main:skills/delta/SKILL.md'], remote)).stdout, '# theirs\n');
});

test('a pull saves an ignored file before another device\'s version replaces it', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  await writeFile(path.join(vaultPath, '.git', 'info', 'exclude'), 'notes.md\n');
  await writeFile(skillFile(vaultPath, 'alpha', 'notes.md'), 'ignored here\n');
  await writeFile(skillFile(other, 'alpha', 'notes.md'), 'from the other device\n');
  await syncVault({ vaultPath: other });

  const { conflicts: [saved] } = await syncVault(options);
  assert.equal(await readFile(path.join(saved.savedPath, 'notes.md'), 'utf8'), 'ignored here\n');
  assert.equal(await readFile(skillFile(vaultPath, 'alpha', 'notes.md'), 'utf8'), 'from the other device\n');
});

test('two devices adding the same files at once is not a conflict', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  for (const vault of [other, vaultPath]) {
    await mkdir(path.join(vault, 'skills', 'delta', 'more'), { recursive: true });
    await writeFile(skillFile(vault, 'delta'), '# same\n');
    await writeFile(skillFile(vault, 'delta', 'more/notes.md'), 'same\n');
  }
  await syncVault({ vaultPath: other });
  const result = await syncVault(options);
  assert.deepEqual([result.conflicts, result.undeleted], [[], []]);
  assert.equal(await readFile(skillFile(vaultPath, 'delta', 'more/notes.md'), 'utf8'), 'same\n');
});

for (const committed of [false, true]) {
  test(`an ${committed ? 'unpushed' : 'uncommitted'} edit never moves into a similar new skill`, async (t) => {
    const { vaultPath, other, options } = await twoDevices(t);
    const body = (name) => `---\nname: ${name}\ndescription: Shared words that make two skills look alike to Git.\n---\nSteps\n`;
    await writeFile(skillFile(vaultPath, 'alpha'), body('alpha'));
    await syncVault(options);
    await syncVault({ vaultPath: other });
    await deleteSkillFromVault({ vaultPath: other, skillName: 'alpha' });
    await mkdir(path.join(other, 'skills', 'delta'));
    await writeFile(skillFile(other, 'delta'), body('delta'));
    await syncVault({ vaultPath: other });

    await writeFile(skillFile(vaultPath, 'alpha'), `${body('alpha')}edited here\n`);
    if (committed) await commitAll(vaultPath, 'mine');
    const { conflicts } = await syncVault(options);
    assert.equal(await readFile(skillFile(vaultPath, 'delta'), 'utf8'), body('delta'));
    assert.deepEqual(conflicts.map(({ unit }) => unit), ['skills/alpha']);
    assert.match(await readFile(path.join(conflicts[0].savedPath, 'SKILL.md'), 'utf8'), /edited here/);
  });
}
