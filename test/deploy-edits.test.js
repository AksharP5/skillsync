import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, applyLinks, installSkill } from '../src/core/device.js';
import { rebuildRegistry } from '../src/core/registry.js';

async function fixture(t) {
  const root = await tempDir(t, 'skillsync-deploy-edits-');
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'target');
  const options = { vaultPath, deviceId: 'local' };
  const skill = (parent, name) => path.join(parent, name, 'SKILL.md');
  const publish = async (content) => {
    for (const name of ['alpha', 'bravo']) {
      await mkdir(path.join(vaultPath, 'skills', name), { recursive: true });
      await writeFile(skill(path.join(vaultPath, 'skills'), name), `# ${name} ${content}\n`);
    }
    await rebuildRegistry(vaultPath);
  };
  await publish('first');
  await addTarget({ ...options, name: 'codex', targetPath, mode: 'copy', autoImport: false });
  for (const skillName of ['alpha', 'bravo']) await installSkill({ ...options, skillName, targets: ['codex'] });
  await applyLinks(options);
  await publish('second');
  return {
    options, targetPath,
    read: (name) => readFile(skill(targetPath, name), 'utf8'),
    edit: (name, content) => writeFile(skill(targetPath, name), content),
  };
}

test('an edit made while other copies deploy is kept and reported', async (t) => {
  const { options, targetPath, read, edit } = await fixture(t);
  await assert.rejects(applyLinks({
    ...options,
    fault: async (index) => { if (index === 0) await edit('bravo', '# bravo edited\n'); },
  }), /bravo changed while sync was updating it/);
  assert.equal(await read('alpha'), '# alpha first\n');
  assert.equal(await read('bravo'), '# bravo edited\n');
  assert.deepEqual((await readdir(targetPath)).sort(), ['alpha', 'bravo']);

  const { blockedPaths } = await applyLinks({ ...options, skipBlockedPaths: true });
  assert.equal(blockedPaths.length, 1);
  assert.equal(await read('alpha'), '# alpha second\n');
  assert.equal(await read('bravo'), '# bravo edited\n');
});

test('an edit made after a sync was killed survives its recovery', async (t) => {
  const { options, targetPath, read, edit } = await fixture(t);
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { applyLinks } from ${JSON.stringify(new URL('../src/core/device.js', import.meta.url).href)};
    await applyLinks({ ...${JSON.stringify(options)}, fault: () => process.kill(process.pid, 'SIGKILL') });
  `], { stdio: 'inherit' });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  assert.equal(await read('alpha'), '# alpha second\n');
  await edit('alpha', '# alpha edited\n');

  const { blockedPaths } = await applyLinks({ ...options, skipBlockedPaths: true });
  assert.equal(blockedPaths.length, 1);
  assert.equal(await read('alpha'), '# alpha edited\n');
  assert.equal(await read('bravo'), '# bravo second\n');
  assert.deepEqual((await readdir(targetPath)).sort(), ['alpha', 'bravo']);
});
