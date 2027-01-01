import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git } from '../src/core/git.js';
import { syncVault } from '../src/core/sync.js';

async function setup(t) {
  const root = await tempDir(t, 'skillsync-git-settings-');
  const [vaultPath, remote, other] = ['vault', 'remote.git', 'other'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  await makeSkill(path.join(vaultPath, 'skills'), 'alpha');
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', remote, other]);
  return { root, vaultPath, remote, other };
}

async function signWith(vaultPath, program) {
  await git(['config', 'commit.gpgsign', 'true'], vaultPath);
  await git(['config', 'gpg.program', program], vaultPath);
}

const published = async (remote, ...args) => (await git([...args, 'main'], remote)).stdout;

test('a signing key the service cannot reach does not stop new and rebased commits from syncing', async (t) => {
  const { root, vaultPath, remote, other } = await setup(t);
  await makeSkill(path.join(other, 'skills'), 'theirs');
  await makeSkill(path.join(other, 'skills'), 'alpha', '# edited there\n');
  await syncVault({ vaultPath: other });
  await makeSkill(path.join(vaultPath, 'skills'), 'committed');
  await makeSkill(path.join(vaultPath, 'skills'), 'alpha', '# edited here\n');
  await git(['add', '-A'], vaultPath);
  await git(['commit', '--quiet', '-m', 'mine'], vaultPath);
  await signWith(vaultPath, path.join(root, 'missing-gpg'));
  await makeSkill(path.join(vaultPath, 'skills'), 'edited');

  const { pushed, conflicts } = await syncVault({ vaultPath });
  assert.equal(pushed, true);
  assert.deepEqual(conflicts.map(({ unit }) => unit), ['skills/alpha']);
  const files = await published(remote, 'ls-tree', '-r', '--name-only');
  for (const name of ['theirs', 'committed', 'edited']) assert.ok(files.includes(`skills/${name}/SKILL.md`), name);
});

test('commits stay signed when signing works', async (t) => {
  const { root, vaultPath, remote } = await setup(t);
  const program = path.join(root, 'gpg');
  await writeFile(program, `#!/bin/sh
cat > /dev/null
echo '[GNUPG:] SIG_CREATED ' >&2
printf -- '-----BEGIN PGP SIGNATURE-----\\n\\ntest\\n-----END PGP SIGNATURE-----\\n'
`, { mode: 0o755 });
  await signWith(vaultPath, program);
  await makeSkill(path.join(vaultPath, 'skills'), 'beta');

  assert.equal((await syncVault({ vaultPath })).pushed, true);
  assert.match(await published(remote, 'cat-file', 'commit'), /^gpgsig /m);
});

test('a commit that fails for another reason still reports that reason', async (t) => {
  const { root, vaultPath } = await setup(t);
  await signWith(vaultPath, path.join(root, 'missing-gpg'));
  await writeFile(path.join(vaultPath, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "blocked by policy" >&2\nexit 1\n', { mode: 0o755 });
  await makeSkill(path.join(vaultPath, 'skills'), 'beta');
  await assert.rejects(syncVault({ vaultPath }), /blocked by policy/);
});

test('strict line ending checks do not stop a sync', async (t) => {
  const { vaultPath, remote, other } = await setup(t);
  await makeSkill(path.join(other, 'skills'), 'theirs');
  await syncVault({ vaultPath: other });
  await git(['config', 'core.autocrlf', 'true'], vaultPath);
  await git(['config', 'core.safecrlf', 'true'], vaultPath);
  await makeSkill(path.join(vaultPath, 'skills'), 'beta', '# one\n# two\n');

  assert.equal((await syncVault({ vaultPath })).pushed, true);
  assert.match(await published(remote, 'ls-tree', '-r', '--name-only'), /skills\/beta\/SKILL\.md/);
});
