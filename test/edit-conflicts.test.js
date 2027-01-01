import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { seedSharedPluginProfile } from '../test-support/plugin-profile.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git, pullRebase, run, savedConflicts } from '../src/core/git.js';
import { addSkillToVault, deleteSkillFromVault } from '../src/core/registry.js';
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

  for (const [change, file] of [['edited a file in', 'tool.md'], ['added a file to', 'added.md']]) {
    test(`a skill with ${how} deletion here comes back whole when another device ${change} it`, async (t) => {
      const { vaultPath, remote, other, options } = await twoDevices(t);
      await writeFile(skillFile(other, 'alpha', file), 'from the other device\n');
      await syncVault({ vaultPath: other });
      await deleteSkillFromVault({ vaultPath, skillName: 'alpha' });
      if (committed) await commitAll(vaultPath, 'delete');

      const result = await syncVault(options);
      assert.deepEqual([result.undeleted, result.conflicts], [['skills/alpha'], []]);
      assert.equal(await readFile(skillFile(vaultPath, 'alpha'), 'utf8'), '# alpha\n');
      assert.equal((await git(['show', `main:skills/alpha/${file}`], remote)).stdout, 'from the other device\n');
      assert.equal((await git(['show', 'main:skills/alpha/SKILL.md'], remote)).stdout, '# alpha\n');
      assert.deepEqual((await syncVault(options)).undeleted, []);
    });
  }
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

test('a pull replaces a local link with a folder without touching the files it points to', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  const outside = path.join(path.dirname(vaultPath), 'notes');
  await mkdir(outside);
  await writeFile(path.join(outside, 'draft.md'), 'private draft\n');
  await symlink(outside, skillFile(vaultPath, 'alpha', 'docs'));
  await mkdir(skillFile(other, 'alpha', 'docs'));
  await writeFile(skillFile(other, 'alpha', 'docs/draft.md'), 'published\n');
  await syncVault({ vaultPath: other });

  const { conflicts: [saved] } = await syncVault(options);
  assert.equal(await readFile(path.join(outside, 'draft.md'), 'utf8'), 'private draft\n');
  assert.equal(await readlink(path.join(saved.savedPath, 'docs')), outside);
  assert.equal(await readFile(skillFile(vaultPath, 'alpha', 'docs/draft.md'), 'utf8'), 'published\n');
});

test('a pull keeps ignored files when a file replaces a directory or vice versa', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  await writeFile(path.join(vaultPath, '.git', 'info', 'exclude'), 'docs\nnotes\n');
  await mkdir(skillFile(vaultPath, 'alpha', 'docs'));
  await writeFile(skillFile(vaultPath, 'alpha', 'docs/local'), 'draft\n');
  await writeFile(skillFile(vaultPath, 'alpha', 'notes'), 'local notes\n');
  await mkdir(skillFile(other, 'alpha', 'notes'));
  await writeFile(skillFile(other, 'alpha', 'notes/remote'), 'remote notes\n');
  await writeFile(skillFile(other, 'alpha', 'docs'), 'published\n');
  await syncVault({ vaultPath: other });

  const { conflicts: [saved] } = await syncVault(options);
  assert.equal(await readFile(path.join(saved.savedPath, 'docs/local'), 'utf8'), 'draft\n');
  assert.equal(await readFile(path.join(saved.savedPath, 'notes'), 'utf8'), 'local notes\n');
  assert.equal(await readFile(skillFile(vaultPath, 'alpha', 'docs'), 'utf8'), 'published\n');
});

test('a local file recreated after a committed deletion is not an incoming addition', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  await rm(skillFile(vaultPath, 'alpha', 'tool.md'));
  await commitAll(vaultPath, 'remove old tool');
  await writeFile(skillFile(vaultPath, 'alpha', 'tool.md'), 'my new tool\n');
  await writeFile(skillFile(other, 'beta'), '# remote beta\n');
  await syncVault({ vaultPath: other });
  const result = await syncVault(options);
  assert.deepEqual(result.conflicts, []);
  assert.equal(await readFile(skillFile(vaultPath, 'alpha', 'tool.md'), 'utf8'), 'my new tool\n');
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

test('a conflict keeps distinct staged and working edits, including local siblings', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  const file = skillFile(vaultPath, 'alpha');
  await writeFile(file, '# staged\n');
  await git(['add', '--', file], vaultPath);
  await writeFile(file, '# latest\n');
  await writeFile(path.join(vaultPath, '.git', 'info', 'exclude'), 'draft.md\n');
  await writeFile(skillFile(vaultPath, 'alpha', 'draft.md'), 'draft\n');
  for (const vault of [vaultPath, other]) await writeFile(skillFile(vault, 'alpha', 'notes.md'), 'same\n');
  await writeFile(skillFile(other, 'alpha'), '# theirs\n');
  await syncVault({ vaultPath: other });
  const { conflicts: [saved] } = await syncVault(options);
  assert.equal((await git(['show', 'stash@{0}^2:skills/alpha/SKILL.md'], vaultPath)).stdout, '# staged\n');
  assert.equal(await readFile(path.join(saved.savedPath, 'SKILL.md'), 'utf8'), '# latest\n');
  assert.equal(await readFile(path.join(saved.savedPath, 'draft.md'), 'utf8'), 'draft\n');
  assert.equal(await readFile(path.join(saved.savedPath, 'notes.md'), 'utf8'), 'same\n');
  assert.equal(await readFile(file, 'utf8'), '# theirs\n');
});

test('a concurrent addition with a different executable bit keeps the local script', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  await writeFile(skillFile(vaultPath, 'alpha', 'run.sh'), 'exit 0\n', { mode: 0o755 });
  await writeFile(skillFile(other, 'alpha', 'run.sh'), 'exit 0\n', { mode: 0o644 });
  await syncVault({ vaultPath: other });
  const { conflicts: [saved] } = await syncVault(options);
  assert.ok((await stat(path.join(saved.savedPath, 'run.sh'))).mode & 0o100);
  assert.equal((await stat(skillFile(vaultPath, 'alpha', 'run.sh'))).mode & 0o100, 0);
});

test('an edit during replay is never overwritten by the final checkout', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  const file = skillFile(vaultPath, 'alpha');
  await writeFile(file, '# local\n');
  await commitAll(vaultPath, 'mine');
  await writeFile(file, '# staged edit\n');
  await git(['add', file], vaultPath);
  await writeFile(file, '# latest edit\n');
  await writeFile(skillFile(other, 'alpha'), '# theirs\n');
  await syncVault({ vaultPath: other });
  await writeFile(path.join(vaultPath, '.git/hooks/post-rewrite'),
    `#!/bin/sh\necho 'edited while pulling' > '${file.replaceAll("'", "'\\''")}'\n`, { mode: 0o755 });
  await assert.rejects(syncVault(options), /not uptodate|overwritten|changed during sync/);
  assert.equal(await readFile(file, 'utf8'), 'edited while pulling\n');
  assert.deepEqual(await savedConflicts(vaultPath), []);
  assert.equal((await git(['stash', 'list'], vaultPath)).stdout, '');
});

test('a killed replay cannot publish a mixture of the two skills on retry', async (t) => {
  const { vaultPath, other, remote, options } = await twoDevices(t);
  await writeFile(skillFile(other, 'alpha'), '# theirs\n');
  await syncVault({ vaultPath: other });
  await writeFile(skillFile(vaultPath, 'alpha'), '# local\n');
  await commitAll(vaultPath, 'first local change');
  await writeFile(skillFile(vaultPath, 'alpha', 'tool.md'), 'second change\n');
  await commitAll(vaultPath, 'second local change');

  const hook = path.join(vaultPath, '.git/hooks/post-rewrite');
  const script = `
    import { writeFile } from 'node:fs/promises';
    import { syncVault } from '${new URL('../src/core/sync.js', import.meta.url)}';
    await writeFile(${JSON.stringify(hook)}, '#!/bin/sh\\nkill -KILL ' + process.pid + '\\n', { mode: 0o755 });
    await syncVault(${JSON.stringify(options)});
  `;
  await assert.rejects(run(process.execPath, ['--input-type=module', '-e', script]), /failed \(null\)/);
  await rm(hook);
  assert.equal(await readFile(skillFile(vaultPath, 'alpha'), 'utf8'), '# local\n');
  const { conflicts: [saved] } = await syncVault(options);
  assert.equal(await readFile(path.join(saved.savedPath, 'tool.md'), 'utf8'), 'second change\n');
  assert.equal((await git(['show', 'main:skills/alpha/SKILL.md'], remote)).stdout, '# theirs\n');
  assert.equal((await git(['show', 'main:skills/alpha/tool.md'], remote)).stdout, 'tool\n');
});

test('a locked branch stops a pull before it changes the live files or index', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  const lock = path.join(vaultPath, '.git', 'refs', 'heads', 'main.lock');
  await writeFile(skillFile(other, 'alpha'), '# second\n');
  await syncVault({ vaultPath: other });
  await writeFile(lock, 'busy');
  await assert.rejects(syncVault(options), /main\.lock/);
  assert.equal(await readFile(skillFile(vaultPath, 'alpha'), 'utf8'), '# alpha\n');
  assert.equal((await git(['status', '--porcelain'], vaultPath)).stdout, '');
  await writeFile(skillFile(other, 'alpha'), '# third\n');
  await syncVault({ vaultPath: other });
  await rm(lock);
  assert.deepEqual((await syncVault(options)).conflicts, []);
  assert.equal(await readFile(skillFile(vaultPath, 'alpha'), 'utf8'), '# third\n');
});

test('an interrupted checkout finishes the entire winning skill before a no-pull sync can commit it', async (t) => {
  const { vaultPath, other, remote, options } = await twoDevices(t);
  await writeFile(skillFile(other, 'alpha'), '# winner\n');
  await syncVault({ vaultPath: other });
  await writeFile(skillFile(vaultPath, 'alpha'), '# local\n');
  await writeFile(skillFile(vaultPath, 'alpha', 'tool.md'), 'local tool\n');
  const bin = path.join(path.dirname(vaultPath), 'bin');
  await mkdir(bin);
  const actualGit = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
  // Model the point between two file writes in Git's checkout.
  await writeFile(path.join(bin, 'git'), `#!/bin/sh
if echo "$*" | grep -q 'read-tree -m -u'; then
  printf '# winner\\n' >skills/alpha/SKILL.md
  kill -KILL "$PPID"
  exit 1
fi
exec "$REAL_GIT" "$@"
`, { mode: 0o755 });
  const script = `
    import { syncVault } from '${new URL('../src/core/sync.js', import.meta.url)}';
    await syncVault(${JSON.stringify(options)});
  `;
  await assert.rejects(run(process.execPath, ['--input-type=module', '-e', script], {
    env: { PATH: bin + path.delimiter + process.env.PATH, REAL_GIT: actualGit },
  }), /failed \(null\)/);
  const tool = skillFile(vaultPath, 'alpha', 'tool.md');
  assert.equal(await readFile(tool, 'utf8'), 'local tool\n');
  await writeFile(tool, 'saved after interruption\n');
  const { conflicts } = await syncVault({ ...options, pull: false });
  assert.equal(await readFile(tool, 'utf8'), 'tool\n');
  const saved = await Promise.all(conflicts.map(({ savedPath }) => readFile(path.join(savedPath, 'tool.md'), 'utf8')));
  assert.deepEqual(saved.sort(), ['local tool\n', 'saved after interruption\n']);
  assert.equal((await git(['show', 'main:skills/alpha/tool.md'], remote)).stdout, 'tool\n');
});

test('an unrelated pull preserves a committed switch from tracked to ignored files', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  await git(['rm', '--cached', 'skills/alpha/tool.md'], vaultPath);
  await writeFile(skillFile(vaultPath, 'alpha', '.gitignore'), 'tool.md\n');
  await writeFile(skillFile(vaultPath, 'alpha'), '# mine\n');
  await commitAll(vaultPath, 'stop tracking tool');
  await writeFile(skillFile(other, 'beta'), '# other\n');
  await syncVault({ vaultPath: other });
  const result = await syncVault(options);
  assert.equal(await readFile(skillFile(vaultPath, 'alpha'), 'utf8'), '# mine\n');
  assert.equal((await git(['ls-files', 'skills/alpha/tool.md'], vaultPath)).stdout, '');
  assert.deepEqual(result.conflicts, []);
});

test('pruned private worktree metadata cannot block later pulls', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  const previous = path.join(vaultPath, '.git', 'skillsync', 'pulls', 'pull-abc123');
  await mkdir(path.join(previous, 'vault'), { recursive: true });
  await writeFile(path.join(previous, 'vault', '.git'), 'gitdir: ../../../../worktrees/pruned\n');
  await utimes(previous, 1, 1);
  await writeFile(skillFile(other, 'beta'), '# updated\n');
  await syncVault({ vaultPath: other });
  await syncVault(options);
  assert.equal(await readFile(skillFile(vaultPath, 'beta'), 'utf8'), '# updated\n');
});

for (const gitFile of ['complete', 'empty', 'missing']) test(`a sync killed while Git prepares its private checkout does not block later syncs (${gitFile} .git file)`, async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  const pulls = path.join(vaultPath, '.git', 'skillsync', 'pulls');
  const previous = path.join(pulls, 'pull-abc123');
  await mkdir(previous, { recursive: true });
  // Git holds this lock until the checkout is complete.
  await git(['worktree', 'add', '--quiet', '--detach', '--no-checkout', path.join(previous, 'vault')], vaultPath);
  await git(['worktree', 'lock', '--reason', 'initializing', path.join(previous, 'vault')], vaultPath);
  if (gitFile !== 'complete') await rm(path.join(previous, 'vault', '.git'));
  if (gitFile === 'empty') await writeFile(path.join(previous, 'vault', '.git'), '');
  await utimes(previous, 1, 1);
  await writeFile(skillFile(other, 'beta'), '# updated\n');
  await syncVault({ vaultPath: other });
  await syncVault(options);
  assert.equal(await readFile(skillFile(vaultPath, 'beta'), 'utf8'), '# updated\n');
  assert.deepEqual(await readdir(pulls), []);
  assert.equal((await git(['worktree', 'list', '--porcelain'], vaultPath)).stdout.match(/^worktree /gm).length, 1);
});

for (const committed of [false, true]) {
  test(`an edited child and a replacement file share one conflict backup (${committed ? 'committed' : 'uncommitted'})`, async (t) => {
    const { vaultPath, other, options } = await twoDevices(t);
    const docs = path.join(vaultPath, 'docs');
    await mkdir(docs);
    await writeFile(path.join(docs, 'existing.md'), 'base\n');
    await syncVault(options);
    await git(['pull', '--quiet', '--ff-only'], other);
    await writeFile(path.join(other, 'docs', 'existing.md'), 'remote edit\n');
    await syncVault({ vaultPath: other });

    await rm(docs, { recursive: true });
    await writeFile(docs, 'local file\n');
    if (committed) await commitAll(vaultPath, 'replace docs with a file');
    const { conflicts, undeleted } = await syncVault(options);
    assert.equal(await readFile(path.join(docs, 'existing.md'), 'utf8'), 'remote edit\n');
    assert.deepEqual(conflicts.map(({ unit }) => unit), ['docs']);
    assert.equal(await readFile(conflicts[0].savedPath, 'utf8'), 'local file\n');
    assert.deepEqual(undeleted, []);
  });
}

for (const here of ['docs', 'docs/a.md']) {
  test(`a file and directory conflict preserves the local ${here}`, async (t) => {
    const { vaultPath, other, options } = await twoDevices(t);
    const there = here === 'docs' ? 'docs/a.md' : 'docs';
    for (const [root, file, contents] of [[vaultPath, here, 'mine'], [other, there, 'other']]) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), contents);
    }
    await commitAll(vaultPath, 'local docs');
    await syncVault({ vaultPath: other });
    const script = `
      import { syncVault } from '${new URL('../src/core/sync.js', import.meta.url)}';
      await syncVault(${JSON.stringify(options)});
    `;
    await run(process.execPath, ['--input-type=module', '-e', script], { env: { GIT_EDITOR: 'false' } });
    assert.equal(await readFile(path.join(vaultPath, there), 'utf8'), 'other');
    const [backup] = await savedConflicts(vaultPath);
    assert.equal(await readFile(backup.savedPath, 'utf8'), 'mine');
    assert.deepEqual((await readdir(vaultPath)).filter((name) => name.startsWith('docs~')), []);
  });
}

test('a pull leaves untracked children alone when a staged deletion becomes a directory', async (t) => {
  const { vaultPath, other } = await twoDevices(t);
  await writeFile(skillFile(other, 'beta'), '# remote beta\n');
  await syncVault({ vaultPath: other });

  const original = 'skills/alpha/tool.md';
  const folder = path.join(vaultPath, original);
  await git(['rm', original], vaultPath);
  await mkdir(folder);
  await writeFile(path.join(folder, 'staged [1].md'), 'staged\n');
  await git(['--literal-pathspecs', 'add', '--', original + '/staged [1].md'], vaultPath);
  await writeFile(path.join(folder, 'local.md'), 'untracked\n');
  const status = async () => (await git(['status', '--porcelain', '-uall', '-z'], vaultPath)).stdout;
  const before = await status();
  assert.ok(before.includes('?? skills/alpha/tool.md/local.md'));

  await pullRebase(vaultPath);
  assert.equal(await readFile(skillFile(vaultPath, 'beta'), 'utf8'), '# remote beta\n');
  assert.equal(await status(), before);
  assert.equal(await readFile(path.join(folder, 'local.md'), 'utf8'), 'untracked\n');
  assert.equal((await git(['show', ':' + original + '/staged [1].md'], vaultPath)).stdout, 'staged\n');
});

test('an unrelated pull preserves a staged directory-to-file replacement', async (t) => {
  const { vaultPath, other } = await twoDevices(t);
  await mkdir(path.join(vaultPath, 'docs'));
  await writeFile(path.join(vaultPath, 'docs', 'a.md'), 'a\n');
  await writeFile(path.join(vaultPath, 'docs', 'b.md'), 'b\n');
  await commitAll(vaultPath, 'add docs');
  await git(['push', '--quiet'], vaultPath);
  await git(['pull', '--quiet', '--ff-only'], other);

  await writeFile(skillFile(other, 'beta'), '# remote beta\n');
  await syncVault({ vaultPath: other });

  await rm(path.join(vaultPath, 'docs'), { recursive: true });
  await writeFile(path.join(vaultPath, 'docs'), 'staged file\n');
  await git(['add', '-A'], vaultPath);

  await pullRebase(vaultPath);
  assert.equal(await readFile(path.join(vaultPath, 'docs'), 'utf8'), 'staged file\n');
  assert.equal(await readFile(skillFile(vaultPath, 'beta'), 'utf8'), '# remote beta\n');
  assert.equal((await git(['show', ':docs'], vaultPath)).stdout, 'staged file\n');
  assert.equal((await git(['status', '--porcelain'], vaultPath)).stdout, 'A  docs\nD  docs/a.md\nD  docs/b.md\n');
});

async function interruptPull(vaultPath, stage) {
  const bin = path.join(path.dirname(vaultPath), 'bin');
  await mkdir(bin);
  const actualGit = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
  await writeFile(path.join(bin, 'git'), `#!/bin/sh
if echo "$*" | grep -q 'read-tree --reset' && [ "$STAGE" = "before finishing" ]; then
  echo "interrupted checkout" >&2
  exit 1
fi
if echo "$*" | grep -q 'read-tree -m -u' && [ "$STAGE" != "during checkout" ] && [ "$STAGE" != "before finishing" ]; then
  if [ "$STAGE" = "after writing" ]; then "$REAL_GIT" "$@" || exit $?; fi
  echo "interrupted checkout" >&2
  exit 1
fi
if echo "$*" | grep -q 'read-tree -n -m -u' && [ "$STAGE" = "during checkout" ]; then
  echo 'local edit' > draft.md
fi
exec "$REAL_GIT" "$@"
`, { mode: 0o755 });
  const script = `
    import { pullRebase } from ${JSON.stringify(new URL('../src/core/git.js', import.meta.url).href)};
    await pullRebase(${JSON.stringify(vaultPath)});
  `;
  return run(process.execPath, ['--input-type=module', '-e', script], {
    env: { PATH: bin + path.delimiter + process.env.PATH, REAL_GIT: actualGit, STAGE: stage },
  });
}

for (const stage of ['during checkout', 'before writing', 'after writing']) {
  test(`a pull backs up only local edits to ignored files when interrupted ${stage}`, async (t) => {
    const { vaultPath, other, options } = await twoDevices(t);
    await writeFile(path.join(vaultPath, '.git', 'info', 'exclude'), 'draft.md\nclean.md\nalias.md\nrun.sh\n');
    await writeFile(path.join(other, 'clean.md'), 'unchanged\n');
    if (stage === 'after writing') await symlink('clean.md', path.join(other, 'alias.md'));
    await writeFile(path.join(other, 'run.sh'), 'exit 0\n', { mode: 0o755 });
    await writeFile(path.join(other, 'draft.md'), 'published\n');
    await commitAll(other, 'publish the draft');
    await git(['push', '--quiet'], other);

    const pull = interruptPull(vaultPath, stage);
    const draft = path.join(vaultPath, 'draft.md');
    if (stage !== 'during checkout') {
      await assert.rejects(pull, /interrupted checkout/);
      if (stage === 'after writing') await chmod(path.join(vaultPath, 'run.sh'), 0o644);
      await writeFile(draft, 'local edit\n');
      if (stage === 'after writing') await pullRebase(vaultPath);
      else await syncVault({ ...options, pull: false });
    } else {
      await pull;
    }

    assert.equal(await readFile(draft, 'utf8'), 'published\n');
    const backups = new Map((await savedConflicts(vaultPath)).map(({ unit, savedPath }) => [unit, savedPath]));
    assert.deepEqual([...backups.keys()].sort(), stage === 'after writing' ? ['draft.md', 'run.sh'] : ['draft.md']);
    assert.equal(await readFile(backups.get('draft.md'), 'utf8'), 'local edit\n');
    if (stage === 'after writing') {
      assert.equal((await stat(backups.get('run.sh'))).mode & 0o100, 0);
      assert.equal(await readlink(path.join(vaultPath, 'alias.md')), 'clean.md');
    }
  });
}

test('a retried pull replaces files that a full disk cut short and saves edits', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  await writeFile(path.join(other, '.gitattributes'), 'crlf.md text eol=crlf\n');
  for (const file of ['crlf.md', 'new.md', 'tool.md', 'missing.md']) {
    await writeFile(skillFile(other, 'alpha', file), 'first line\nsecond line\n');
  }
  await writeFile(skillFile(other, 'beta'), '# beta from the other device\n');
  await syncVault({ vaultPath: other });
  await assert.rejects(interruptPull(vaultPath, 'before writing'), /interrupted checkout/);

  await writeFile(path.join(vaultPath, '.gitattributes'), 'crlf.md text eol=crlf\n');
  await writeFile(skillFile(vaultPath, 'alpha', 'crlf.md'), 'first line\r\nsec');
  await writeFile(skillFile(vaultPath, 'alpha', 'new.md'), 'first line\nsec');
  await writeFile(skillFile(vaultPath, 'alpha', 'tool.md'), '');
  await rm(skillFile(vaultPath, 'beta'));
  const edit = skillFile(vaultPath, 'alpha', 'missing.md');
  await writeFile(edit, 'first line, edited here\n');

  const { committed, conflicts } = await syncVault({ ...options, pull: false });
  assert.equal(committed, false);
  assert.deepEqual(conflicts.map(({ unit }) => unit), ['skills/alpha']);
  assert.equal(await readFile(path.join(conflicts[0].savedPath, 'missing.md'), 'utf8'), 'first line, edited here\n');
  for (const file of ['new.md', 'tool.md', 'missing.md']) {
    assert.equal(await readFile(skillFile(vaultPath, 'alpha', file), 'utf8'), 'first line\nsecond line\n');
  }
  assert.equal(await readFile(skillFile(vaultPath, 'alpha', 'crlf.md'), 'utf8'), 'first line\r\nsecond line\r\n');
  assert.equal(await readFile(skillFile(vaultPath, 'beta'), 'utf8'), '# beta from the other device\n');
});

test('a retried pull saves an edit to a file that another device deleted', async (t) => {
  const { vaultPath, other, options } = await twoDevices(t);
  await rm(skillFile(other, 'alpha', 'tool.md'));
  await syncVault({ vaultPath: other });
  await assert.rejects(interruptPull(vaultPath, 'before writing'), /interrupted checkout/);

  const tool = skillFile(vaultPath, 'alpha', 'tool.md');
  await writeFile(tool, 'edited here\n');
  const { conflicts } = await syncVault({ ...options, pull: false });
  await assert.rejects(stat(tool), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(conflicts[0].savedPath, 'tool.md'), 'utf8'), 'edited here\n');
});

test('an edit made after an interrupted pull wrote its files is kept and shared', async (t) => {
  const { vaultPath, remote, other, options } = await twoDevices(t);
  await writeFile(skillFile(other, 'alpha'), '# alpha from the other device\n');
  await writeFile(skillFile(other, 'beta'), '# beta from the other device\n');
  await syncVault({ vaultPath: other });
  await assert.rejects(interruptPull(vaultPath, 'before finishing'), /interrupted checkout/);

  assert.equal(await readFile(skillFile(vaultPath, 'alpha'), 'utf8'), '# alpha from the other device\n');
  await writeFile(skillFile(vaultPath, 'alpha'), '# alpha from the other device\nedited here\n');
  assert.deepEqual((await syncVault(options)).conflicts, []);
  assert.equal((await git(['show', 'main:skills/alpha/SKILL.md'], remote)).stdout, '# alpha from the other device\nedited here\n');
  assert.equal((await git(['show', 'main:skills/beta/SKILL.md'], remote)).stdout, '# beta from the other device\n');
});

test('adding a skill after an interrupted pull does not stop later syncs', async (t) => {
  const { vaultPath, remote, other, options } = await twoDevices(t);
  await mkdir(path.join(other, 'skills', 'theirs'));
  await writeFile(skillFile(other, 'theirs'), '# theirs\n');
  await syncVault({ vaultPath: other });
  await assert.rejects(interruptPull(vaultPath, 'before writing'), /interrupted checkout/);

  const sourcePath = path.join(path.dirname(vaultPath), 'mine');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'SKILL.md'), '# mine\n');
  await addSkillToVault({ vaultPath, sourcePath, name: 'mine' });

  assert.equal((await syncVault({ ...options, pull: false })).pushed, true);
  const { stdout } = await git(['ls-tree', '--name-only', 'main:skills'], remote);
  assert.deepEqual(stdout.trim().split('\n'), ['alpha', 'beta', 'gamma', 'mine', 'theirs']);
});

test('a retried pull saves only the replaced folders with new or edited files', async (t) => {
  const { vaultPath, other } = await twoDevices(t);
  for (const folder of ['edited', 'unchanged']) {
    await mkdir(path.join(other, folder));
    await writeFile(path.join(other, folder, 'notes'), 'original\n');
  }
  await commitAll(other, 'add folders');
  await git(['push', '--quiet'], other);
  await pullRebase(vaultPath);
  for (const name of ['edited', 'unchanged', 'new']) {
    const file = path.join(other, name);
    await rm(file, { recursive: true, force: true });
    await writeFile(file, 'incoming\n');
  }
  await commitAll(other, 'replace folders with files');
  await git(['push', '--quiet'], other);
  await assert.rejects(interruptPull(vaultPath, 'before writing'), /interrupted checkout/);

  await writeFile(path.join(vaultPath, 'edited', 'notes'), 'edited locally\n');
  await mkdir(path.join(vaultPath, 'new', 'deep'), { recursive: true });
  await writeFile(path.join(vaultPath, 'new', 'deep', 'notes'), 'new locally\n');
  await pullRebase(vaultPath);

  const backups = new Map((await savedConflicts(vaultPath)).map(({ unit, savedPath }) => [unit, savedPath]));
  assert.deepEqual([...backups.keys()].sort(), ['edited/notes', 'new/deep/notes']);
  assert.equal(await readFile(backups.get('edited/notes'), 'utf8'), 'edited locally\n');
  assert.equal(await readFile(backups.get('new/deep/notes'), 'utf8'), 'new locally\n');
  for (const name of ['edited', 'unchanged', 'new']) {
    assert.equal(await readFile(path.join(vaultPath, name), 'utf8'), 'incoming\n');
  }
});

test('a retried pull protects a new nested repository only while it obstructs the checkout', async (t) => {
  const { vaultPath, other } = await twoDevices(t);
  await writeFile(path.join(other, 'draft'), 'incoming\n');
  await commitAll(other, 'publish draft');
  await git(['push', '--quiet'], other);
  await assert.rejects(interruptPull(vaultPath, 'before writing'), /interrupted checkout/);

  const draft = path.join(vaultPath, 'draft');
  const nested = path.join(draft, 'local');
  await git(['init', '--quiet', '-b', 'main', nested]);
  await writeFile(path.join(nested, 'notes'), 'private\n');
  await commitAll(nested, 'local notes');
  const head = (await git(['rev-parse', 'HEAD'], nested)).stdout;
  await assert.rejects(pullRebase(vaultPath), /nested Git repository draft[/]local/);

  // Replacing a tracked file the incoming commit leaves alone is unrelated.
  const unrelated = skillFile(vaultPath, 'alpha', 'tool.md');
  await rm(unrelated);
  await rename(draft, unrelated);
  await pullRebase(vaultPath);
  assert.equal(await readFile(draft, 'utf8'), 'incoming\n');
  assert.equal((await git(['rev-parse', 'HEAD'], path.join(unrelated, 'local'))).stdout, head);
  assert.equal(await readFile(path.join(unrelated, 'local', 'notes'), 'utf8'), 'private\n');
});

test('recovery leaves a worktree intact when its original repository has moved', async (t) => {
  const { vaultPath, other } = await twoDevices(t);
  await writeFile(path.join(other, 'draft'), 'incoming\n');
  await commitAll(other, 'publish draft');
  await git(['push', '--quiet'], other);
  await assert.rejects(interruptPull(vaultPath, 'before writing'), /interrupted checkout/);

  const nested = path.join(vaultPath, 'draft', 'local');
  await git(['worktree', 'add', '--quiet', '--detach', nested], other);
  const metadata = await readFile(path.join(nested, '.git'), 'utf8');
  await writeFile(path.join(nested, 'notes'), 'unsaved notes\n');
  await rename(other, other + '-moved');

  await assert.rejects(pullRebase(vaultPath), /nested Git repository draft[/]local/);
  assert.equal(await readFile(path.join(nested, 'notes'), 'utf8'), 'unsaved notes\n');
  assert.equal(await readFile(path.join(nested, '.git'), 'utf8'), metadata);
});

for (const [incoming, nestedPath, exclude] of [
  ['sub', 'sub', 'sub/\n'],
  ['sub/x', 'sub', 'sub/\n'],
  ['dir', 'dir/sub', 'dir/\n'],
  ['sub', 'sub', ''],
  ['sub/new.txt', 'sub', 'sub/**\n'],
  ['dir', 'dir/sub', ''],
]) {
  test(`a pull stops before overwriting a nested Git repository (${nestedPath} vs ${incoming}, exclude ${exclude.trim() || 'none'})`, async (t) => {
    const { vaultPath, other } = await twoDevices(t);
    await writeFile(path.join(vaultPath, '.git', 'info', 'exclude'), exclude);
    const nested = path.join(vaultPath, nestedPath);
    await mkdir(nested, { recursive: true });
    await git(['init', '--quiet', '-b', 'main'], nested);
    await writeFile(path.join(nested, 'important.txt'), 'keep me\n');
    await commitAll(nested, 'seed nested repo');
    const original = (await git(['rev-parse', 'HEAD'], nested)).stdout;
    await writeFile(path.join(nested, 'x'), 'local nested x\n');

    const incomingPath = path.join(other, incoming);
    await mkdir(path.dirname(incomingPath), { recursive: true });
    await writeFile(incomingPath, 'upstream\n');
    await commitAll(other, `add ${incoming}`);
    await git(['push', '--quiet'], other);

    await assert.rejects(pullRebase(vaultPath), new RegExp(`nested Git repository ${nestedPath}`));
    assert.equal((await git(['rev-parse', 'HEAD'], nested)).stdout, original);
    assert.equal(await readFile(path.join(nested, 'important.txt'), 'utf8'), 'keep me\n');
    assert.equal(await readFile(path.join(nested, 'x'), 'utf8'), 'local nested x\n');
    assert.deepEqual(await savedConflicts(vaultPath), []);
  });
}

test('a pull protects a Git checkout inside an already tracked folder', async (t) => {
  const { vaultPath, other } = await twoDevices(t);
  const nested = path.join(vaultPath, 'skills', 'alpha');
  await git(['init', '--quiet', '-b', 'main'], nested);
  await commitAll(nested, 'local history');
  const original = (await git(['rev-parse', 'HEAD'], nested)).stdout;

  const incoming = path.join(other, 'skills', 'alpha');
  await rm(incoming, { recursive: true });
  await writeFile(incoming, 'upstream file\n');
  await commitAll(other, 'replace the folder');
  await git(['push', '--quiet'], other);

  await assert.rejects(pullRebase(vaultPath), /nested Git repository skills[/]alpha/);
  assert.equal((await git(['rev-parse', 'HEAD'], nested)).stdout, original);
  assert.equal(await readFile(skillFile(vaultPath, 'alpha'), 'utf8'), '# alpha\n');
  assert.deepEqual(await savedConflicts(vaultPath), []);
});

test('an unrelated pull leaves ignored and untracked nested Git repositories alone', async (t) => {
  const { vaultPath, other } = await twoDevices(t);
  await writeFile(path.join(vaultPath, '.git', 'info', 'exclude'), 'sub/\n');
  const repos = ['sub', 'untracked'].map((name) => path.join(vaultPath, name));
  for (const nested of repos) {
    await mkdir(nested);
    await git(['init', '--quiet', '-b', 'main'], nested);
    await writeFile(path.join(nested, 'important.txt'), 'keep me\n');
    await commitAll(nested, 'seed nested repo');
  }

  await writeFile(skillFile(other, 'beta'), '# updated beta\n');
  await commitAll(other, 'update beta');
  await git(['push', '--quiet'], other);

  await pullRebase(vaultPath);
  assert.equal(await readFile(skillFile(vaultPath, 'beta'), 'utf8'), '# updated beta\n');
  for (const nested of repos) {
    assert.equal(await readFile(path.join(nested, 'important.txt'), 'utf8'), 'keep me\n');
  }
  assert.deepEqual(await savedConflicts(vaultPath), []);
});

for (const [change, apply, shared] of [
  ['edited', (vault) => writeFile(skillFile(vault, 'alpha'), '# edited\n'), ['alpha', 'beta', 'gamma']],
  ['created', async (vault) => {
    await mkdir(path.dirname(skillFile(vault, 'delta')));
    await writeFile(skillFile(vault, 'delta'), '# delta\n');
  }, ['alpha', 'beta', 'delta', 'gamma']],
  ['removed', (vault) => rm(path.join(vault, 'skills', 'gamma'), { recursive: true }), ['alpha', 'beta']],
]) {
  test(`a skill ${change} while sync runs is shared by that sync`, async (t) => {
    const { vaultPath, other, options } = await twoDevices(t);
    await seedSharedPluginProfile(vaultPath, [options.deviceId], { agent: 'codex', plugins: ['tool@market'] });
    let pending = true;
    // Sync looks for the agents' commands after it has recorded the skills and before it checks them.
    const commandAvailable = async () => {
      if (pending) await apply(vaultPath);
      pending = false;
      return false;
    };

    await syncVault({ ...options, pluginCommands: { commandAvailable } });

    assert.equal(pending, false);
    await pullRebase(other);
    assert.deepEqual(await readdir(path.join(other, 'skills')), shared);
    assert.equal(await readFile(skillFile(other, 'alpha'), 'utf8'), await readFile(skillFile(vaultPath, 'alpha'), 'utf8'));
  });
}
