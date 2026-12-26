import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, lstat, mkdir, readFile, readdir, rm, rmdir, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { tempDir } from '../test-support/temp-dir.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';
import { writeJson } from '../src/core/fs.js';
import { generateGroups } from '../src/core/groups.js';
import { saveRegistry } from '../src/core/registry.js';

async function createVault(t, packs) {
  const vaultPath = await tempDir(t, 'skillsync-groups-test-');
  await saveRegistry(vaultPath, { skills: { example: {} } });
  await writeJson(path.join(vaultPath, 'groups.json'), { packs });
  await generateGroups({ vaultPath });
  return vaultPath;
}

test('source overrides replace HyperFrames defaults and agree with the generated source sections', async (t) => {
  const vaultPath = await createVault(t, {});
  await saveRegistry(vaultPath, { skills: { ordinary: {}, 'motion-graphics': {}, hyperframes: {} } });
  const labels = [
    ['curated', 'Mine / curated'],
    ['generated', 'Generated / experimental'],
    ['third_party', 'Third-party / imported'],
    ['bundled', 'Bundled / default'],
    ['unknown', 'Unclassified'],
  ];
  for (const [overrides, source] of [
    [[], 'curated'],
    [['unknown'], 'unknown'],
    [['custom-source'], 'unknown'],
    [['generated', 'unknown'], 'unknown'],
    [['unknown', 'generated'], 'generated'],
    [['generated', 'custom-source'], 'unknown'],
    [['user'], 'curated'],
    [['mine'], 'curated'],
    [['personal'], 'curated'],
    [['third_party'], 'third_party'],
    [['third-party'], 'third_party'],
    [['bundled'], 'bundled'],
  ]) {
    const packs = { hyperframes: ['hyperframes', 'motion-graphics', 'ordinary'] };
    const sources = Object.fromEntries(overrides.map((label) => [label, ['hyperframes', 'absent', 'hyperframes']]));
    await writeJson(path.join(vaultPath, 'groups.json'), { packs, sources });
    const { sourceCounts } = await generateGroups({ vaultPath });
    const context = JSON.stringify(overrides);
    const expected = { curated: ['motion-graphics'], unknown: ['ordinary'] };
    (expected[source] ??= []).unshift('hyperframes');
    const summaryOrder = [...new Set([source, 'curated', 'unknown'])];
    assert.deepEqual(Object.entries(sourceCounts), summaryOrder.map((key) => [key, expected[key].length]), context);

    const index = await readFile(path.join(vaultPath, 'GROUPS.md'), 'utf8');
    const sections = index.split('## Sources\n\n')[1].split('\n\n## Packs')[0];
    assert.equal(sections, labels.filter(([key]) => expected[key]).map(([key, label]) => [
      `### ${label} (${expected[key].length})`,
      '',
      ...expected[key].map((name) => `- [${name}](skills/${name}/SKILL.md)`),
    ].join('\n')).join('\n\n'), context);
  }
});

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

test('packs and categories contain only registered names in sorted order', async (t) => {
  const vaultPath = await createVault(t, {});
  const names = ['2', '10', 'toString', 'hasOwnProperty', 'missing', '2'];
  await saveRegistry(vaultPath, {
    skills: { '2': {}, '10': {}, toString: {}, spare: {} },
  });
  await writeJson(path.join(vaultPath, 'groups.json'), {
    packs: { chosen: names },
    categories: { picked: names },
  });

  await generateGroups({ vaultPath });

  const manifest = JSON.parse(await readFile(path.join(vaultPath, 'packs/chosen.json'), 'utf8'));
  assert.deepEqual(manifest.skills, ['10', '2', 'toString']);
  const index = await readFile(path.join(vaultPath, 'GROUPS.md'), 'utf8');
  const picked = index.split('<details><summary>Picked (3)</summary>\n\n')[1]?.split('\n\n</details>')[0];
  assert.equal(picked, [
    '- [10](skills/10/SKILL.md)',
    '- [2](skills/2/SKILL.md)',
    '- [toString](skills/toString/SKILL.md)',
  ].join('\n'));
});

test('catalog order is independent of locale and breaks equal title ties by pack name', async (t) => {
  const vaultPath = await createVault(t, {});
  const entries = [
    ['second', { title: 'Älg', skills: ['example'] }],
    ['third', { title: 'Zeta', skills: ['example'] }],
    ['first', { title: 'Älg', skills: ['example'] }],
    ['fourth', { title: 'alpha', skills: ['example'] }],
  ];
  const categories = [['Zeta', []], ['Ä', []], ['alpha', []], ['A\u0308', []]];
  async function configure(packs, groups) {
    await writeJson(path.join(vaultPath, 'groups.json'), {
      packs: Object.fromEntries(packs),
      categories: Object.fromEntries(groups),
    });
  }
  await configure(entries, categories);
  const moduleUrl = new URL('../src/core/groups.js', import.meta.url).href;
  const generate = [
    `import { generateGroups } from ${JSON.stringify(moduleUrl)};`,
    'await generateGroups({ vaultPath: process.argv[1] });',
  ].join('\n');
  let previous;
  for (const [locale, reversed] of [['en_US.UTF-8', false], ['sv_SE.UTF-8', false], ['en_US.UTF-8', true]]) {
    if (reversed) await configure(entries.toReversed(), categories.toReversed());
    execFileSync(process.execPath, ['--input-type=module', '--eval', generate, vaultPath], {
      env: { ...process.env, LANG: locale, LC_ALL: locale },
    });
    const index = await readFile(path.join(vaultPath, 'GROUPS.md'), 'utf8');
    assert.deepEqual([...index.matchAll(/^### \[.*\]\(groups\/([^/]+)\.md\)/gm)].map(([, name]) => name),
      ['third', 'fourth', 'first', 'second'], locale);
    assert.deepEqual([...index.matchAll(/^<details><summary>(.*) \(\d+\)<\/summary>$/gm)].map(([, title]) => title),
      ['A\u0308', 'Zeta', 'Alpha', 'First', 'Fourth', 'Second', 'Third', 'Ä'], locale);
    if (previous !== undefined) assert.equal(index, previous, locale);
    previous = index;
  }
});

test('repeat generation keeps unchanged timestamps and only refreshes changed output', async (t) => {
  const vaultPath = await createVault(t, { kept: ['example'], changed: ['example'], obsolete: ['example'] });
  const files = ['README.md', 'GROUPS.md', 'packs/kept.json', 'groups/kept.md', 'packs/changed.json', 'groups/changed.md'];
  const oldDate = new Date('2000-01-01T00:00:00.000Z');
  const oldTime = oldDate.toISOString();
  const read = (name) => readFile(path.join(vaultPath, name), 'utf8');
  const obsoleteFiles = ['packs/obsolete.json', 'groups/obsolete.md'];
  const obsolete = await Promise.all(obsoleteFiles.map(read));
  const before = new Map();
  for (const name of files) {
    const file = path.join(vaultPath, name);
    const bytes = (await read(name)).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/, oldTime);
    await writeFile(file, bytes);
    await utimes(file, oldDate, oldDate);
    before.set(name, bytes);
  }

  await generateGroups({ vaultPath });

  for (const name of files) {
    assert.equal(await read(name), before.get(name), name);
    assert.equal((await lstat(path.join(vaultPath, name))).mtimeMs, oldDate.getTime(), name);
  }

  await writeJson(path.join(vaultPath, 'groups.json'), {
    packs: { kept: ['example'], changed: { title: 'New title', skills: ['example'] } },
  });
  await generateGroups({ vaultPath });

  const index = await read('GROUPS.md');
  assert.match(index, /### \[New title\]/);
  assert.doesNotMatch(index, /Obsolete/);
  assert.ok(!index.includes(oldTime));
  const changed = JSON.parse(await read('packs/changed.json'));
  assert.equal(changed.title, 'New title');
  assert.ok(Date.parse(changed.generated_at) > oldDate.getTime());
  assert.ok(index.includes(`Last generated: ${changed.generated_at}`));
  assert.match(await read('groups/changed.md'), /^# New title\n/);
  for (const name of ['packs/kept.json', 'groups/kept.md']) {
    assert.equal(await read(name), before.get(name), name);
    assert.equal((await lstat(path.join(vaultPath, name))).mtimeMs, oldDate.getTime(), name);
  }
  for (const [position, name] of obsoleteFiles.entries()) {
    await assert.rejects(read(name), { code: 'ENOENT' });
    await writeFile(path.join(vaultPath, name), obsolete[position]);
  }
  await utimes(path.join(vaultPath, 'GROUPS.md'), oldDate, oldDate);

  await generateGroups({ vaultPath });

  for (const name of obsoleteFiles) await assert.rejects(read(name), { code: 'ENOENT' });
  assert.equal((await lstat(path.join(vaultPath, 'GROUPS.md'))).mtimeMs, oldDate.getTime());
});

test('generation preserves a timestamp from a faster device and repairs damaged outputs', async (t) => {
  const vaultPath = await createVault(t, { kept: ['example'] });
  const file = (name) => path.join(vaultPath, name);
  const manifest = file('packs/kept.json');
  const index = file('GROUPS.md');
  const readManifest = async () => JSON.parse(await readFile(manifest, 'utf8'));
  const fasterDevice = new Date(Date.now() + 5 * 60_000).toISOString();
  for (const [timestamp, keep] of [['2000-02-30T00:00:00.000Z', false], [fasterDevice, true]]) {
    await writeFile(index, (await readFile(index, 'utf8')).replace(/^Last generated: .*$/m, `Last generated: ${timestamp}`));
    await writeJson(manifest, { ...await readManifest(), generated_at: timestamp });

    await generateGroups({ vaultPath });

    const repaired = (await readManifest()).generated_at;
    assert.equal(repaired === timestamp, keep);
    assert.equal(new Date(repaired).toISOString(), repaired);
    const indexText = await readFile(index, 'utf8');
    assert.equal(indexText.match(/^Last generated: (.*)$/m)?.[1], repaired);
  }

  const indexText = await readFile(index, 'utf8');
  const indexBytes = Buffer.from(indexText.replace(/^Last generated: .*$/m, 'Last generated: 2000-01-01T00:00:00.000Z'));
  await writeFile(index, indexBytes);
  const page = file('groups/kept.md');
  const pageBytes = await readFile(page);
  await unlink(page);
  await writeFile(manifest, '{invalid JSON');
  await writeFile(file('README.md'), '# Corrupt\n');

  await generateGroups({ vaultPath });

  assert.deepEqual(await readFile(index), indexBytes);
  assert.deepEqual(await readFile(page), pageBytes);
  assert.deepEqual((await readManifest()).skills, ['example']);
  assert.match(await readFile(file('README.md'), 'utf8'), /^# skills\n/);
});

test('generation updates an unreadable output and still reports a failed write', {
  skip: process.platform === 'win32' || !process.getuid || process.getuid() === 0,
}, async (t) => {
  const vaultPath = await createVault(t, { kept: ['example'] });
  const index = path.join(vaultPath, 'GROUPS.md');
  const original = await readFile(index, 'utf8');
  await writeFile(index, original.replace('# Skill groups', '# Other groups'));
  await chmod(index, 0o200);
  try {
    await assert.rejects(readFile(index), { code: 'EACCES' });
    await generateGroups({ vaultPath });
    assert.equal((await lstat(index)).mode & 0o777, 0o200);
  } finally {
    await chmod(index, 0o600);
  }
  assert.match(await readFile(index, 'utf8'), /^# Skill groups\n/);

  await writeFile(index, original.replace('# Skill groups', '# Other groups'));
  await chmod(vaultPath, 0o500);
  try {
    await assert.rejects(generateGroups({ vaultPath }), { code: 'EACCES' });
  } finally {
    await chmod(vaultPath, 0o700);
  }
});

test('regenerating a page never changes another file that shares its contents on disk', async (t) => {
  const vaultPath = await createVault(t, { team: ['example'] });
  const page = path.join(vaultPath, 'groups', 'team.md');
  const notes = path.join(vaultPath, 'my-notes.md');
  await writeFile(notes, 'Personal notes\n');
  await rm(page);
  await link(notes, page);

  await generateGroups({ vaultPath });
  assert.equal(await readFile(notes, 'utf8'), 'Personal notes\n');
  assert.match(await readFile(page, 'utf8'), /^# Team/);
});

test('a folder where a pack page belongs stops generation before any file changes', async (t) => {
  const vaultPath = await createVault(t, {});
  const page = path.join(vaultPath, 'groups', 'second.md');
  await mkdir(page);
  await writeJson(path.join(vaultPath, 'groups.json'), {
    packs: { first: { skills: ['example'] }, second: { skills: ['example'] } },
  });
  const outputs = async () => [
    await readFile(path.join(vaultPath, 'README.md'), 'utf8'),
    await readFile(path.join(vaultPath, 'GROUPS.md'), 'utf8'),
    await readdir(path.join(vaultPath, 'packs')),
    await readdir(path.join(vaultPath, 'groups')),
  ];
  const before = await outputs();

  await assert.rejects(generateGroups({ vaultPath }), /Pack output is not a regular file: .*second\.md/);
  assert.deepEqual(await outputs(), before);

  await rmdir(page);
  await generateGroups({ vaultPath });
  assert.deepEqual((await readdir(path.join(vaultPath, 'groups'))).sort(), ['first.md', 'second.md']);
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

test('malformed group configuration preserves every generated file in preview and write modes', async (t) => {
  const vaultPath = await createVault(t, { kept: ['example'] });
  const readOutputs = async () => {
    const files = ['README.md', 'GROUPS.md'];
    for (const directory of ['packs', 'groups']) {
      for (const file of await readdir(path.join(vaultPath, directory))) files.push(path.join(directory, file));
    }
    return Promise.all(files.map(async file => [file, await readFile(path.join(vaultPath, file))]));
  };
  const before = await readOutputs();
  const invalidElements = [false, 42, {}, null, []];
  const invalidConfigs = [
    null, [], true, 42, 'groups',
    ...[[], null, true, 42, 'starter'].map(packs => ({ packs })),
    ...[true, 42, '', null, {}, { skill: ['example'] }, { skills: null },
      ...invalidElements.flatMap(bad => [[bad], { skills: ['example', bad] }]),
    ].map(kept => ({ packs: { kept } })),
  ];
  for (const field of ['title', 'description']) {
    for (const bad of invalidElements) {
      invalidConfigs.push({ packs: { next: { [field]: bad, skills: ['example'] } } });
    }
  }
  for (const field of ['categories', 'sources']) {
    for (const bad of [false, 42, 'example', null, []]) invalidConfigs.push({ packs: {}, [field]: bad });
    for (const bad of [false, 42, 'example', null, {}, ...invalidElements.map(bad => ['example', bad])]) {
      invalidConfigs.push({ packs: {}, [field]: { custom: bad } });
    }
  }
  for (const config of invalidConfigs) {
    await writeJson(path.join(vaultPath, 'groups.json'), config);
    for (const write of [false, true]) {
      const context = JSON.stringify({ config, write });
      await assert.rejects(generateGroups({ vaultPath, write }), /groups\.json/, context);
      assert.deepEqual(await readOutputs(), before, context);
    }
  }
});

test('empty and populated labels, skill lists and pack text keep their generated meanings', async (t) => {
  const vaultPath = await createVault(t, {});
  const packs = {
    'my-pack': { title: '', description: '', skills: ['example'] },
    named: { title: 'My title', description: 'My description', skills: ['example'] },
    empty: [],
  };
  await writeJson(path.join(vaultPath, 'groups.json'), {
    packs, sources: { mine: ['example'], bundled: [] }, categories: { 'hand-picked': ['example'], empty: [] },
  });
  const result = await generateGroups({ vaultPath });
  assert.equal(result.packCount, 2);
  assert.deepEqual(result.sourceCounts, { curated: 1 });
  const manifest = name => readFile(path.join(vaultPath, 'packs', name + '.json'), 'utf8').then(JSON.parse);
  assert.equal((await manifest('my-pack')).title, 'My Pack');
  const named = await manifest('named');
  assert.equal(named.title, 'My title');
  assert.equal(named.description, 'My description');
  const groups = await readFile(path.join(vaultPath, 'GROUPS.md'), 'utf8');
  assert.match(groups, /Hand Picked \(1\)/);
  assert.match(groups, /Empty \(0\)/);
});

test('a broken groups config link preserves generated files until the target is restored', async (t) => {
  const vault = await createVault(t, { kept: ['example'] });
  const config = path.join(vault, 'groups.json');
  const target = path.join(vault, 'shared-config.json');
  const files = ['README.md', 'GROUPS.md', 'packs/kept.json', 'groups/kept.md'];
  const snapshot = () => Promise.all(files.map((file) => readFile(path.join(vault, file), 'utf8')));
  const before = await snapshot();
  await unlink(config);
  await symlink(target, config);
  for (const write of [false, true]) {
    await assert.rejects(generateGroups({ vaultPath: vault, write }), /Cannot read group configuration.*groups\.json/);
    assert.deepEqual(await snapshot(), before);
  }
  await writeJson(target, { packs: { restored: ['example'] } });
  await generateGroups({ vaultPath: vault });
  assert.deepEqual(await readdir(path.join(vault, 'packs')), ['restored.json']);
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

test('obsolete pack cleanup compares original page bytes across repeated generation', async (t) => {
  const cases = [
    ['edited-single-byte', 'Edited \ufffd title', Buffer.from([0xff])],
    ['edited-truncated-sequence', 'Edited \ufffd title', Buffer.from([0xe2, 0x82])],
    ['generated-unicode', 'Generated \ufffd title'],
    ['generated-surrogate', 'Generated \ud800 title'],
  ];
  const packs = Object.fromEntries(cases.map(([name, title]) => [name, { title, skills: ['example'] }]));
  const vaultPath = await createVault(t, packs);
  const groups = path.join(vaultPath, 'groups');
  const replacement = Buffer.from('\ufffd');
  const edited = new Map();
  for (const [name, , invalidBytes] of cases) {
    if (!invalidBytes) continue;
    const file = `${name}.md`;
    const before = await readFile(path.join(groups, file));
    const offset = before.indexOf(replacement);
    assert.ok(offset >= 0, name);
    const after = Buffer.concat([before.subarray(0, offset), invalidBytes, before.subarray(offset + replacement.length)]);
    assert.notDeepEqual(after, before);
    assert.equal(after.toString('utf8'), before.toString('utf8'));
    await writeFile(path.join(groups, file), after);
    edited.set(file, after);
  }

  for (const nextPacks of [{ renamed: ['example'] }, {}]) {
    await writeJson(path.join(vaultPath, 'groups.json'), { packs: nextPacks });
    await generateGroups({ vaultPath });

    const names = Object.keys(nextPacks);
    assert.deepEqual(await readdir(path.join(vaultPath, 'packs')), names.map((name) => `${name}.json`));
    assert.deepEqual((await readdir(groups)).sort(), [...edited.keys(), ...names.map((name) => `${name}.md`)].sort());
    for (const [file, bytes] of edited) assert.deepEqual(await readFile(path.join(groups, file)), bytes);
  }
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

test('category headings capitalize Unicode words and preserve literal markup', async (t) => {
  const vaultPath = await createVault(t, {});
  await saveRegistry(vaultPath, { skills: { example: {}, second: {} } });
  const cases = [
    ['Plain-Cut', ['example'], 'Plain Cut (1)'],
    ['Video <Draft> & QA', ['example', 'second'], 'Video &lt;Draft&gt; &amp; QA (2)'],
    ['already &#60; encoded', ['second'], 'Already &amp;#60; Encoded (1)'],
    ['</summary> > Cut', [], '&lt;/Summary&gt; &gt; Cut (0)'],
    ['"interview" & Q&A', ['example'], '"Interview" &amp; Q&amp;A (1)'],
    ['älg', ['example'], 'Älg (1)'],
    ['e\u0301lan_API-v2 <draft>', ['second'], 'E\u0301lan API V2 &lt;Draft&gt; (1)'],
    ['3d NASA/Q&A', ['second'], '3d NASA/Q&amp;A (1)'],
    ['ßeta', [], 'SSeta (0)'],
    ['\u{10428}word', [], '\u{10400}word (0)'],
    ['\u0301elan', [], '\u0301Elan (0)'],
  ];
  const categories = Object.fromEntries(cases.map(([name, names]) => [name, names]));
  await writeJson(path.join(vaultPath, 'groups.json'), { packs: { älg: ['example'] }, categories });
  await generateGroups({ vaultPath });

  const index = await readFile(path.join(vaultPath, 'GROUPS.md'), 'utf8');
  const headings = [...index.matchAll(/^<details><summary>(.*)<\/summary>$/gm)].map(([, title]) => title);
  assert.deepEqual(headings.sort(), cases.map(([, , title]) => title).sort());
  assert.match(index, /^### \[Älg\]\(groups\/%C3%A4lg\.md\) \(1\)$/m);
  assert.match(await readFile(path.join(vaultPath, 'groups', 'älg.md'), 'utf8'), /^# Älg\n/);
  const manifest = JSON.parse(await readFile(path.join(vaultPath, 'packs', 'älg.json'), 'utf8'));
  assert.equal(manifest.title, 'Älg');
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

test('a failed group update leaves the index, manifests and pages together', {
  skip: !process.getuid || process.getuid() === 0,
}, async (t) => {
  const vaultPath = await createVault(t, { team: ['example'], old: ['example'] });
  const files = ['GROUPS.md', 'groups/team.md', 'packs/team.json', 'groups/old.md', 'packs/old.json'];
  const snapshot = () => Promise.all(files.map((name) => readFile(path.join(vaultPath, name), 'utf8')));
  const before = await snapshot();
  await writeJson(path.join(vaultPath, 'groups.json'), {
    packs: { team: { title: 'New title', skills: ['example'] }, added: ['example'] },
  });
  const groups = path.join(vaultPath, 'groups');
  await chmod(groups, 0o555);
  try {
    await assert.rejects(generateGroups({ vaultPath }), { code: 'EACCES' });
  } finally {
    await chmod(groups, 0o755);
  }
  assert.deepEqual(await snapshot(), before);

  await scopedMock(t, 'unlink', async (original, file) => {
    if (file === path.join(vaultPath, 'packs/old.json')) throw new Error('failed to remove old manifest');
    await original(file);
  }, () => assert.rejects(generateGroups({ vaultPath }), /failed to remove old manifest/));
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual((await readdir(groups)).sort(), ['old.md', 'team.md']);
  assert.deepEqual((await readdir(path.join(vaultPath, 'packs'))).sort(), ['old.json', 'team.json']);
});
