import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { addTarget, applyLinks, installSkills, loadLocalDevice, saveDevice } from '../src/core/device.js';
import { rebuildRegistry } from '../src/core/registry.js';

const exec = promisify(execFile);
const deviceModule = new URL('../src/core/device.js', import.meta.url).href;

test('scan persistence is locale independent while inspection retains display order', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-scan-collation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'target');
  const options = { vaultPath, deviceId: 'local' };
  for (const parent of ['z', 'ø']) {
    for (const directory of [path.join(vaultPath, 'skills', parent), path.join(targetPath, parent, 'alpha')]) {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'SKILL.md'), `# ${parent}\n`);
    }
  }
  // Put projection destinations beside the duplicate-name local skills in the scan.
  const installed = path.join(targetPath, 'installed');
  await rebuildRegistry(vaultPath);
  await addTarget({ ...options, name: 'codex', targetPath: installed, scanPath: targetPath, autoImport: false });
  await installSkills({ ...options, skillNames: ['z', 'ø'], targets: ['codex'] });
  await applyLinks(options);

  const localPath = path.join(vaultPath, '.skillsync-local', 'devices', 'local.json');
  const reportPath = path.join(vaultPath, 'state', 'local.json');
  const snapshot = () => Promise.all([localPath, reportPath].map((file) => readFile(file, 'utf8')));
  let first;
  for (const [locale, names] of [
    ['en_US.UTF-8', ['ø', 'z']],
    ['sv_SE.UTF-8', ['z', 'ø']],
    ['en_US.UTF-8', ['ø', 'z']],
  ]) {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', `
      const { scanTargets, inspectTargets } = await import(process.argv[1]);
      const options = JSON.parse(process.argv[2]);
      await scanTargets(options);
      console.log(JSON.stringify((await inspectTargets(options)).skills.map(({ path }) => path)));
    `, deviceModule, JSON.stringify(options)], {
      env: { ...process.env, HOME: root, LANG: locale, LC_ALL: locale }, timeout: 20_000,
    });
    assert.deepEqual(JSON.parse(stdout), [
      ...names.map((name) => name + '/alpha'), ...names.map((name) => 'installed/' + name),
    ], locale);
    const current = await snapshot();
    if (first) assert.deepEqual(current, first, locale);
    first ??= current;
  }
  const [local, report] = first.map((value) => JSON.parse(value).detected.codex);
  assert.deepEqual(local.map(({ path }) => path), ['z/alpha', 'ø/alpha', 'installed/z', 'installed/ø']);
  assert.deepEqual(report, [
    { name: 'alpha', in_vault: false }, { name: 'z', in_vault: true }, { name: 'ø', in_vault: true },
  ]);
  for (const name of ['z', 'ø']) {
    assert.equal(await readFile(path.join(installed, name, 'SKILL.md'), 'utf8'), `# ${name}\n`);
  }

  // Keep canonically equivalent spellings distinct, without requiring both as directory names.
  const device = await loadLocalDevice(vaultPath, 'local');
  const [decomposed, composed] = ['cafe\u0301', 'café'];
  const alternate = { name: decomposed, path: 'alternate', in_vault: true };
  let saved;
  for (const names of [[composed, decomposed], [decomposed, composed]]) {
    device.detected.codex = [...names.map((name) => ({ name, path: name })), alternate];
    await saveDevice(vaultPath, device);
    const current = await snapshot();
    if (saved) assert.deepEqual(current, saved);
    saved ??= current;
  }
  assert.deepEqual(JSON.parse(saved[1]).detected.codex, [
    { name: decomposed, in_vault: true }, { name: composed, in_vault: false },
  ]);
});
