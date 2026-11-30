import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { writeJson } from '../src/core/fs.js';
import { generateGroups } from '../src/core/groups.js';
import { saveRegistry } from '../src/core/registry.js';

async function createVault(t, packs) {
  const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-groups-test-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  await saveRegistry(vaultPath, { skills: { example: {} } });
  await writeJson(path.join(vaultPath, 'groups.json'), { packs });
  await generateGroups({ vaultPath });
  return vaultPath;
}

for (const [description, names] of [
  ['case', ['Tools', 'tools']],
  ['normalization', ['résumé', 're\u0301sume\u0301']],
  ['Unicode encoding', ['mark\uD800', 'mark\uFFFD']],
]) {
  test(`pack output names that differ in ${description} follow the destination filesystem`, async (t) => {
    const directory = await createVault(t, { retained: ['example'] });
    const vaultPath = path.relative(process.cwd(), directory);
    const [first, second] = names;
    const file = (name) => path.join(vaultPath, name);
    const pack = (name) => file(`packs/${name}.json`);
    const page = (name) => file(`groups/${name}.md`);
    const generate = (write = true) => generateGroups({ vaultPath, write });
    await saveRegistry(vaultPath, { skills: { example: {}, first: {}, second: {} } });
    const setPacks = (left, right) => writeJson(file('groups.json'), {
      packs: { retained: ['example'], [first]: [left], [second]: [right] },
    });
    // Query the actual destination using native lookup, independently of generation.
    await writeFile(pack(first), '', { flag: 'wx' });
    const aliased = await lstat(pack(second)).then(() => true, (error) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    await unlink(pack(first));

    const outputs = async () => {
      const names = ['README.md', 'GROUPS.md'];
      for (const folder of ['packs', 'groups']) {
        const entries = await readdir(file(folder));
        names.push(...entries.sort().map((entry) => path.join(folder, entry)));
      }
      return Promise.all(names.map(async (name) => [name, await readFile(file(name))]));
    };
    const checkPack = async (name, skill) => {
      const manifest = JSON.parse(await readFile(pack(name)));
      assert.equal(manifest.name, name);
      assert.deepEqual(manifest.skills, [skill]);
      assert.ok((await readFile(page(name), 'utf8')).includes(`[${skill}](../skills/${skill}/SKILL.md)`));
    };

    await setPacks('first', 'second');
    const before = await outputs();
    assert.equal((await generate(false)).packCount, 3);
    assert.deepEqual(await outputs(), before);
    if (!aliased) {
      await generate();
      await checkPack(first, 'first');
      await checkPack(second, 'second');
      return;
    }

    await assert.rejects(generate(), /Pack output.*alias/);
    assert.deepEqual(await outputs(), before);
    await setPacks('first', 'unregistered');
    assert.equal((await generate()).packCount, 2);
    await checkPack(first, 'first');
    await writeFile(page(first), '# Edited group page\n');
    const withFirst = await outputs();
    await setPacks('first', 'second');
    await assert.rejects(generate(), /Pack output.*alias/);
    assert.deepEqual(await outputs(), withFirst);

    if (description === 'case') {
      await setPacks('unregistered', 'second');
      await assert.rejects(generate(), /aliases an existing filename/);
      assert.deepEqual(await outputs(), withFirst);
    }
  });
}

test('generated packs and their links match the intersection of configured and available skills', async (t) => {
  const vaultPath = await createVault(t, { obsolete: ['example'] });
  const names = ['first', 'second', 'third'];
  const select = (mask) => names.filter((_, i) => mask & (1 << i));
  for (let available = 0; available < 8; available++) {
    await saveRegistry(vaultPath, { skills: Object.fromEntries(select(available).map((name) => [name, {}])) });
    for (let selected = 0; selected < 8; selected++) {
      const skills = select(selected).reverse();
      const list = [...skills, ...skills];
      await writeJson(path.join(vaultPath, 'groups.json'), { packs: { chosen: selected % 2 ? list : { skills: list } } });

      const { packCount } = await generateGroups({ vaultPath });

      const expected = select(selected & available);
      assert.equal(packCount, expected.length ? 1 : 0);
      assert.deepEqual(await readdir(path.join(vaultPath, 'packs')), expected.length ? ['chosen.json'] : []);
      assert.deepEqual(await readdir(path.join(vaultPath, 'groups')), expected.length ? ['chosen.md'] : []);
      if (!expected.length) continue;
      const pack = JSON.parse(await readFile(path.join(vaultPath, 'packs/chosen.json'), 'utf8'));
      const page = await readFile(path.join(vaultPath, 'groups/chosen.md'), 'utf8');
      assert.deepEqual(pack.skills, expected);
      assert.deepEqual(page.split('\n').filter((line) => line.startsWith('- [')),
        expected.map((name) => `- [${name}](../skills/${name}/SKILL.md)`));
    }
  }
});

test('previewing empty packs leaves existing generated files untouched', async (t) => {
  const vaultPath = await createVault(t, { removed: ['example'] });
  const files = ['README.md', 'GROUPS.md', 'packs/removed.json', 'groups/removed.md'];
  const before = await Promise.all(files.map((file) => readFile(path.join(vaultPath, file), 'utf8')));
  await writeJson(path.join(vaultPath, 'groups.json'), { packs: {} });

  const result = await generateGroups({ vaultPath, write: false });

  assert.equal(result.packCount, 0);
  assert.deepEqual(result.files, ['README.md', 'GROUPS.md']);
  assert.deepEqual(await Promise.all(files.map((file) => readFile(path.join(vaultPath, file), 'utf8'))), before);

  await generateGroups({ vaultPath });
  assert.deepEqual(await readdir(path.join(vaultPath, 'packs')), []);
  assert.deepEqual(await readdir(path.join(vaultPath, 'groups')), []);
});

test('malformed group configuration does not replace generated files', async (t) => {
  for (const config of [
    null, [], true, 42, 'groups',
    ...[[], null, true, 42, 'starter'].map((packs) => ({ packs })),
    ...[true, 42, '', null, {}, { skill: ['example'] }, { skills: null },
      ...[false, 42, {}, null, []].flatMap((bad) => [[bad], { skills: ['example', bad] }]),
    ].map((kept) => ({ packs: { kept } })),
  ]) {
    await t.test(JSON.stringify(config), async (t) => {
      const vaultPath = await createVault(t, { kept: ['example'] });
      const files = ['README.md', 'GROUPS.md', 'packs/kept.json', 'groups/kept.md'];
      const before = await Promise.all(files.map((file) => readFile(path.join(vaultPath, file), 'utf8')));
      await writeJson(path.join(vaultPath, 'groups.json'), config);

      await assert.rejects(generateGroups({ vaultPath }), /groups\.json/);

      assert.deepEqual(await Promise.all(files.map((file) => readFile(path.join(vaultPath, file), 'utf8'))), before);
    });
  }
});

test('obsolete pack cleanup preserves unmanaged files and edited group pages', async (t) => {
  const vaultPath = await createVault(t, { edited: ['example'] });
  const editedPage = '# My own pack notes\n';
  await writeFile(path.join(vaultPath, 'groups', 'edited.md'), editedPage);
  const manualPack = JSON.stringify({ name: 'manual', skills: ['example'] });
  await writeFile(path.join(vaultPath, 'packs', 'manual.json'), manualPack);
  await writeFile(path.join(vaultPath, 'groups', 'manual.md'), '# Manual pack\n');
  await writeFile(path.join(vaultPath, 'packs', 'invalid.json'), 'unfinished JSON');
  const mismatchedPack = JSON.parse(await readFile(path.join(vaultPath, 'packs', 'edited.json'), 'utf8'));
  mismatchedPack.name = '../outside';
  await writeJson(path.join(vaultPath, 'packs', 'mismatched.json'), mismatchedPack);
  await writeJson(path.join(vaultPath, 'groups.json'), { packs: {} });

  await generateGroups({ vaultPath });

  assert.deepEqual((await readdir(path.join(vaultPath, 'packs'))).sort(), ['invalid.json', 'manual.json', 'mismatched.json']);
  assert.equal(await readFile(path.join(vaultPath, 'packs', 'manual.json'), 'utf8'), manualPack);
  assert.equal(await readFile(path.join(vaultPath, 'packs', 'invalid.json'), 'utf8'), 'unfinished JSON');
  assert.equal(await readFile(path.join(vaultPath, 'groups', 'edited.md'), 'utf8'), editedPage);
  assert.equal(await readFile(path.join(vaultPath, 'groups', 'manual.md'), 'utf8'), '# Manual pack\n');
});

test('obsolete pack cleanup handles missing pages and preserves symbolic links', async (t) => {
  const vaultPath = await createVault(t, {
    missing: ['example'],
    'linked-page': ['example'],
    'linked-pack': ['example'],
  });
  await unlink(path.join(vaultPath, 'groups', 'missing.md'));
  const pagePath = path.join(vaultPath, 'groups', 'linked-page.md');
  const page = await readFile(pagePath, 'utf8');
  await writeFile(path.join(vaultPath, 'saved-page.md'), page);
  await unlink(pagePath);
  await symlink(path.join(vaultPath, 'saved-page.md'), pagePath);
  const manifestPath = path.join(vaultPath, 'packs', 'linked-pack.json');
  const manifest = await readFile(manifestPath, 'utf8');
  await writeFile(path.join(vaultPath, 'saved-pack.json'), manifest);
  await unlink(manifestPath);
  await symlink(path.join(vaultPath, 'saved-pack.json'), manifestPath);
  await writeJson(path.join(vaultPath, 'groups.json'), { packs: {} });

  await generateGroups({ vaultPath });

  assert.deepEqual(await readdir(path.join(vaultPath, 'packs')), ['linked-pack.json']);
  assert.deepEqual((await readdir(path.join(vaultPath, 'groups'))).sort(), ['linked-pack.md', 'linked-page.md']);
  assert.equal((await lstat(pagePath)).isSymbolicLink(), true);
  assert.equal((await lstat(manifestPath)).isSymbolicLink(), true);
  assert.equal(await readFile(pagePath, 'utf8'), page);
  assert.equal(await readFile(manifestPath, 'utf8'), manifest);
});

test('group links resolve to the original pack and skill filenames', async (t) => {
  const vaultPath = await createVault(t, {});
  const names = ['has space', 'before#after', 'percent%20', 'open(', ']label', 'café'];
  for (const name of names) {
    await saveRegistry(vaultPath, { skills: { [name]: {} } });
    await writeJson(path.join(vaultPath, 'groups.json'), { packs: { [name]: [name] } });
    await generateGroups({ vaultPath });
    const index = await readFile(path.join(vaultPath, 'GROUPS.md'), 'utf8');
    const page = await readFile(path.join(vaultPath, 'groups', name + '.md'), 'utf8');
    for (const [doc, prefix, tail] of [[index, 'groups', '.md'], [index, 'skills', '/SKILL.md'], [page, '../skills', '/SKILL.md']]) {
      const line = doc.split('\n').find((candidate) => candidate.includes('](' + prefix + '/'));
      assert.ok(line, `missing link to ${name} in ${prefix}`);
      const href = line.slice(line.lastIndexOf('](') + 2).split(')')[0];
      assert.doesNotMatch(href, /[\s#()]/);
      assert.equal(decodeURIComponent(href), prefix + '/' + name + tail);
      if (name.startsWith(']')) assert.ok(line.includes('\\]'), line);
    }
  }
});

test('cleanup recognizes group pages produced before filename escaping', async (t) => {
  const vaultPath = await createVault(t, { 'pack #1': ['example'] });
  await saveRegistry(vaultPath, { skills: { 'skill #1': {} } });
  await writeJson(path.join(vaultPath, 'groups.json'), { packs: { 'pack #1': ['skill #1'] } });
  await generateGroups({ vaultPath });
  const page = path.join(vaultPath, 'groups', 'pack #1.md');
  await writeFile(page, [
    '# Pack #1', '', '', '', 'Skills: **1**', '', '```bash', 'skillsync pack install pack #1 --target codex',
    '```', '', '- [skill #1](../skills/skill #1/SKILL.md)', '',
  ].join('\n'));
  await writeJson(path.join(vaultPath, 'groups.json'), { packs: {} });
  await generateGroups({ vaultPath });
  assert.deepEqual(await readdir(path.join(vaultPath, 'groups')), []);
});

test('the install command on each group page passes the literal pack name to the CLI', async (t) => {
  const vaultPath = await createVault(t, {});
  for (const name of ['plain', 'two words', "reader's pack", '#notes', 'v$HOME', '--help', 'line\nbreak']) {
    await writeJson(path.join(vaultPath, 'groups.json'), { packs: { [name]: ['example'] } });
    await generateGroups({ vaultPath });
    const page = await readFile(path.join(vaultPath, 'groups', name + '.md'), 'utf8');
    const command = page.split('```bash\n')[1].split('\n```')[0];
    const argv = execFileSync('bash', ['-c', 'skillsync() { printf "%s\\0" "$@"; }\n' + command], { encoding: 'utf8' });
    const operands = name.startsWith('-') ? ['--target', 'codex', '--', name] : [name, '--target', 'codex'];
    assert.deepEqual(argv.split('\0'), ['pack', 'install', ...operands, '']);
  }
});
