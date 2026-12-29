import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { cliEnv, runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { writePromptPreload } from '../test-support/prompt-preload.js';
import { addTarget, newDevice, saveDevice, setSkillTargets } from '../src/core/device.js';
import { rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';

const execFileAsync = promisify(execFile);

async function fixture(t, {
  initialTargets = [], staged = { demo: ['codex'] }, upstream, prompts,
  workers = ['worker'], prepareState, preload: extraPreload,
}) {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-matrix-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const remote = path.join(root, 'remote.git');
  const other = path.join(root, 'other');
  const env = cliEnv(root);
  const git = (args, cwd) => execFileAsync('git', args, { cwd, env });
  await initGitVault(vaultPath, remote, git);
  for (const name of ['demo', 'another']) {
    const directory = path.join(vaultPath, 'skills', name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'SKILL.md'), `# ${name}\n`);
  }
  await rebuildRegistry(vaultPath);
  await saveDevice(vaultPath, newDevice('controller'));
  for (const deviceId of workers) {
    for (const name of ['codex', 'claude']) {
      await addTarget({ vaultPath, deviceId, name, targetPath: path.join(root, deviceId, name), autoImport: false });
    }
  }
  if (initialTargets.length) {
    await setSkillTargets({ vaultPath, deviceId: 'worker', skillName: 'demo', targets: initialTargets });
  }
  await prepareState?.(vaultPath);
  await publishGitVault(vaultPath, remote, 'seed fixture', git);
  await git(['clone', remote, other]);

  await writeCliConfig(root, vaultPath, 'controller');
  // Match canonical matrix writes and Git lock paths that still use the configured vault.
  const hooks = extraPreload?.({ root, vaultPath, canonicalVaultPath: await realpath(vaultPath) }) ?? '';
  const preload = await writePromptPreload(root, prompts ?? `import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { setSkillTargets } from ${JSON.stringify(pathToFileURL(path.resolve('src/core/device.js')).href)};
import { git } from ${JSON.stringify(pathToFileURL(path.resolve('src/core/git.js')).href)};
const vaultPath = ${JSON.stringify(other)};
const staged = ${JSON.stringify(staged)};
const workers = ${JSON.stringify(workers)};
const rows = Object.keys(staged);
let skillName;
export async function select({ message }) {
  assert.equal(message, 'Editable skill matrix');
  skillName = rows.shift();
  return skillName ? 'skill:' + skillName : 'apply';
}
export async function checkbox({ message, choices }) {
  if (message === skillName + ': assigned devices') {
    assert.equal(choices.find((choice) => choice.value === 'worker').checked,
      skillName === 'demo' && ${initialTargets.length > 0});
    return staged[skillName].length ? workers : [];
  }
  assert.ok(workers.some((worker) => message === 'Install where on ' + worker + '?'));
  return staged[skillName];
}
export async function confirm({ message }) {
  const count = Object.keys(staged).length * workers.length;
  assert.equal(message, 'Write ' + count + ' staged matrix change' + (count === 1 ? '' : 's') + ' and sync once?');
  ${upstream ? `
  await git(['pull', '--rebase'], vaultPath);
  ${upstream}
  await git(['add', '-A'], vaultPath);
  await git(['commit', '-m', 'concurrent assignment change'], vaultPath);
  await git(['push'], vaultPath);
  ` : ''}
  return true;
}
export async function input() { throw Error('Unexpected input'); }
`, { setupStdin: `process.stdin.isTTY = true;
${hooks}` });

  const run = (...args) => runCli(root, args, { env, nodeArgs: ['--import', preload], timeout: 15000 });
  const cli = (...args) => runCli(root, args, { env, timeout: 15000 });
  const manifests = async () => ({
    local: JSON.parse(await readFile(path.join(vaultPath, 'devices', 'worker.json'), 'utf8')),
    upstream: JSON.parse(await readFile(path.join(other, 'devices', 'worker.json'), 'utf8')),
    published: JSON.parse((await git(['show', 'main:devices/worker.json'], remote)).stdout),
  });
  return { edit: () => run('matrix', '--edit'), cli, git, manifests, remote, root, run, vaultPath };
}

test('opening the device list from the matrix does not sync a second time', async (t) => {
  const { root, run } = await fixture(t, {
    prompts: `const answers = ['matrix', 'edit', '', 'quit'];
export async function select() { return answers.shift(); }
`,
    preload: ({ root }) => `process.env.GIT_TRACE = ${JSON.stringify(path.join(root, 'git-trace'))};`,
  });
  await run('ui');
  assert.equal((await readFile(path.join(root, 'git-trace'), 'utf8')).match(/built-in: git fetch /g).length, 1);
});

test('the Devices menu opens each selected device, including one named back, and Back returns to the main menu', async (t) => {
  const prompts = `import assert from 'node:assert/strict';
const steps = [
  ['SkillSync', /^Devices$/], ['Devices', /[(]back[)]/], ['back —', /^Back$/],
  ['SkillSync', /^Devices$/], ['Devices', /^Back$/],
  ['SkillSync', /^Devices$/], ['Devices', /[(]worker[)]/], ['worker —', /^Back$/],
  ['SkillSync', /^Quit$/],
];
export async function select({ message, choices }) {
  const [screen, label] = steps.shift();
  assert.ok(message.startsWith(screen), 'Expected ' + screen + ', saw ' + message);
  return choices.find((choice) => label.test(choice.name)).value;
}
process.on('beforeExit', () => assert.equal(steps.length, 0));
`;
  const { run, vaultPath } = await fixture(t, { prompts });
  await saveDevice(vaultPath, newDevice('back'));

  await run('ui');
});

for (const screen of ['destinations', 'skills']) {
  test(`Devices rejects stale edits in the ${screen} picker without saving other changes`, async (t) => {
    const { run, manifests } = await fixture(t, {
      initialTargets: ['codex'],
      prompts: `import { execFileSync } from 'node:child_process';
const answers = ['devices', 'worker', '${screen}', 'demo'];
export async function select() { return answers.shift() ?? 'quit'; }
export async function checkbox({ message }) {
  if (message.startsWith('Skills assigned to')) return ['another'];
  execFileSync(process.execPath, [process.argv[1], 'install', 'demo', '--global', '--device', 'worker']);
  return message.startsWith('Install where') ? ['claude'] : [];
}
export async function confirm() { return true; }
`,
    });

    await assert.rejects(run('ui'), /demo on worker changed while the Devices menu was open/);
    const { local, published } = await manifests();
    assert.deepEqual(local.installed, { demo: ['codex'] });
    assert.deepEqual(local.global_installed, ['demo']);
    assert.deepEqual(published, local);
  });
}

test('accepting unchanged destinations leaves a newer removal in place', async (t) => {
  const { run, manifests } = await fixture(t, {
    initialTargets: ['codex', 'global'],
    prompts: `import { execFileSync } from 'node:child_process';
const answers = ['devices', 'worker', 'destinations', 'demo', 'quit'];
export async function select() { return answers.shift(); }
export async function checkbox({ choices }) {
  execFileSync(process.execPath, [process.argv[1], 'uninstall', 'demo', '--global', '--device', 'worker']);
  return choices.filter((choice) => choice.checked).map((choice) => choice.value);
}
`,
  });

  assert.match((await run('ui')).stdout, /No assignment changes/);
  const { local, published } = await manifests();
  assert.deepEqual(local.installed, { demo: ['codex'] });
  assert.deepEqual(local.global_installed, []);
  assert.deepEqual(published, local);
});

for (const { name, initialTargets, staged, upstreamTargets } of [
  { name: 'install', initialTargets: [], staged: { demo: ['codex'] }, upstreamTargets: ['claude'] },
  { name: 'removal', initialTargets: ['codex'], staged: { demo: [] }, upstreamTargets: ['codex', 'global'] },
]) {
  test(`matrix ${name} refuses an assignment changed by another clone`, async (t) => {
    const { edit, manifests } = await fixture(t, {
      initialTargets,
      staged,
      upstream: `await setSkillTargets({ vaultPath, deviceId: 'worker', skillName: 'demo', targets: ${JSON.stringify(upstreamTargets)} });`,
    });

    await assert.rejects(edit(), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /demo on worker changed while the matrix editor was open/);
      assert.match(error.stderr, /Reopen the editor to review its current assignments/);
      assert.doesNotMatch(error.stdout, /Matrix changes saved/);
      return true;
    });

    const { local, upstream, published } = await manifests();
    assert.deepEqual(local, upstream);
    assert.deepEqual(published, upstream);
  });
}

test('matrix checks every staged cell before applying any assignment', async (t) => {
  const { edit, manifests } = await fixture(t, {
    staged: { another: ['codex'], demo: ['codex'] },
    upstream: `await setSkillTargets({ vaultPath, deviceId: 'worker', skillName: 'demo', targets: ['claude'] });`,
  });

  await assert.rejects(edit(), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /demo on worker changed while the matrix editor was open/);
    return true;
  });

  const { local, upstream, published } = await manifests();
  assert.deepEqual(local.installed, { demo: ['claude'] });
  assert.deepEqual(local, upstream);
  assert.deepEqual(published, upstream);
});

test('matrix cleanup notice omits a skill assigned elsewhere during the edit', async (t) => {
  const { edit, git, remote } = await fixture(t, {
    initialTargets: ['codex'],
    staged: { demo: [], another: [] },
    async prepareState(vaultPath) {
      await setVaultPolicy({ vaultPath, name: 'delete_unassigned_skills', enabled: true });
      await setSkillTargets({ vaultPath, deviceId: 'controller', skillName: 'another', targets: ['global'] });
    },
    upstream: `await setSkillTargets({ vaultPath, deviceId: 'controller', skillName: 'demo', targets: ['global'] });`,
  });

  const { stdout } = await edit();
  const controller = JSON.parse((await git(['show', 'main:devices/controller.json'], remote)).stdout);
  assert.deepEqual(controller.global_installed, ['demo']);
  assert.match(stdout, /will remove them from the vault: another\./);
});

test('matrix applies a staged cell while preserving an unrelated upstream assignment', async (t) => {
  const { edit, manifests } = await fixture(t, {
    upstream: `await setSkillTargets({ vaultPath, deviceId: 'worker', skillName: 'another', targets: ['claude'] });`,
  });

  const { stdout } = await edit();

  assert.match(stdout, /Matrix changes saved/);
  const { local, published } = await manifests();
  assert.deepEqual(local.installed, { another: ['claude'], demo: ['codex'] });
  assert.deepEqual(published, local);
});

test('matrix accepts destination reordering when applying a staged removal', async (t) => {
  const { edit, manifests } = await fixture(t, {
    initialTargets: ['claude', 'codex', 'global'],
    staged: { demo: [] },
    upstream: `const file = vaultPath + '/devices/worker.json';
  const device = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(device.installed.demo, ['claude', 'codex']);
  device.installed.demo.reverse();
  await writeFile(file, JSON.stringify(device, null, 2) + '\\n');`,
  });

  const { stdout } = await edit();

  assert.match(stdout, /Matrix changes saved/);
  const { local, upstream, published } = await manifests();
  assert.deepEqual(upstream.installed.demo, ['codex', 'claude']);
  assert.deepEqual(local.installed, {});
  assert.deepEqual(local.global_installed, []);
  assert.deepEqual(published, local);
});

test('matrix isolates staged assignments from projection planning and another CLI writer', async (t) => {
  const { edit, root, git, remote } = await fixture(t, {
    workers: ['worker', 'worker-b'],
    preload: ({ root, vaultPath, canonicalVaultPath }) => `
import fs from 'node:fs/promises';
import { execFile as callback } from 'node:child_process';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
const execFile = promisify(callback);
const vault = ${JSON.stringify(vaultPath)};
const firstDevice = ${JSON.stringify(path.join(canonicalVaultPath, 'devices', 'worker.json'))};
const gitState = vault + '/.git/skillsync';
const references = gitState + '/references/lock';
const publication = gitState + '/matrix-publication/lock';
const originalRename = fs.rename;
let checkedProjection = false;
fs.rename = async (source, destination) => {
  await originalRename.call(fs, source, destination);
  if (checkedProjection || destination !== firstDevice) return;
  const first = JSON.parse(await fs.readFile(destination, 'utf8'));
  if (!first.installed.demo?.length) return;
  checkedProjection = true;
  const projection = await execFile(process.execPath, ['--input-type=module', '-e',
    ${JSON.stringify(`import { applyLinks } from '${pathToFileURL(path.resolve('src/core/device.js')).href}';
try {
  await applyLinks({ vaultPath: ${JSON.stringify(vaultPath)}, deviceId: 'worker' });
  console.log('applied');
} catch (error) {
  console.log(error.code);
}`)}], { env: process.env, timeout: 10000 });
  await fs.writeFile(${JSON.stringify(path.join(root, 'concurrent-projection'))}, projection.stdout);
};
const original = fs.rmdir;
let ran = false;
fs.rmdir = async (file, ...args) => {
  await original.call(fs, file, ...args);
  if (ran || (file !== publication && file !== references)) return;
  if (file === references && await fs.stat(publication).then(() => true, () => false)) return;
  const first = JSON.parse(await fs.readFile(vault + '/devices/worker.json', 'utf8'));
  if (!first.installed.demo?.length) return;
  ran = true;
  const second = JSON.parse(await fs.readFile(vault + '/devices/worker-b.json', 'utf8'));
  await execFile(process.execPath, [${JSON.stringify(path.resolve('src/cli.js'))}, 'install', 'demo',
    '--device', 'worker-b', '--target', 'claude'], { env: process.env, timeout: 10000 });
  await fs.writeFile(${JSON.stringify(path.join(root, 'before-competing-install.json'))}, JSON.stringify(second.installed));
};
syncBuiltinESMExports();`,
  });

  assert.match((await edit()).stdout, /Matrix changes saved/);
  assert.equal(await readFile(path.join(root, 'concurrent-projection'), 'utf8'), 'SKILLSYNC_LEASE_BUSY\n');
  await assert.rejects(stat(path.join(root, 'worker/codex/demo')), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'before-competing-install.json'), 'utf8')), {
    demo: ['codex'],
  });
  const published = JSON.parse((await git(['show', 'main:devices/worker-b.json'], remote)).stdout);
  assert.deepEqual(published.installed, { demo: ['claude', 'codex'] });
});

for (const { shape, manualEdit } of [
  { shape: 'legacy', manualEdit: false },
  { shape: 'report-only', manualEdit: false },
  { shape: 'legacy', manualEdit: true },
]) {
  test(`matrix recovery ${manualEdit ? 'preserves intervening edits to' : 'restores'} ${shape} assignments after persistent write denial`, {
    skip: !process.getuid || process.getuid() === 0,
  }, async (t) => {
    const { edit, cli, git, remote, vaultPath } = await fixture(t, {
      workers: ['worker', 'worker-b'],
      prepareState: async (vault) => {
        const desired = path.join(vault, 'devices/worker.json');
        if (shape === 'report-only') {
          await rm(desired);
          return;
        }
        const state = path.join(vault, 'state/worker.json');
        const report = JSON.parse(await readFile(state, 'utf8'));
        await writeFile(desired, '  ' + JSON.stringify({ ...report, globalInstalled: ['another'] }) + '\n\n');
        await chmod(desired, 0o600);
        await rm(state);
      },
      preload: ({ root, canonicalVaultPath }) => `
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const directory = ${JSON.stringify(path.join(canonicalVaultPath, 'devices'))};
const injected = ${JSON.stringify(path.join(root, 'write-denied'))};
const original = fs.writeFile;
fs.writeFile = async (file, ...args) => {
  if (typeof file === 'string' && path.dirname(file) === directory) {
    const first = await fs.readFile(path.join(directory, 'worker.json'), 'utf8').then(JSON.parse, () => null);
    const used = await fs.stat(injected).then(() => true, () => false);
    if (first?.installed?.demo?.includes('codex') && !used) {
      await original.call(fs, injected, '');
      await fs.chmod(directory, 0o555);
    }
  }
  return original.call(fs, file, ...args);
};
syncBuiltinESMExports();`,
    });
    await cli('sync');
    const head = (await git(['rev-parse', 'main'], remote)).stdout;
    const first = path.join(vaultPath, 'devices/worker.json');
    const second = path.join(vaultPath, 'devices/worker-b.json');
    const report = path.join(vaultPath, 'state/worker.json');
    const bytes = (file) => readFile(file).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const originals = await Promise.all([first, second, report].map(bytes));
    try {
      await assert.rejects(edit(), { code: 1, stderr: /EACCES[\s\S]*Matrix assignment recovery also failed/ });
    } finally {
      await chmod(path.dirname(first), 0o755);
    }
    const interrupted = await readFile(first);
    assert.deepEqual(JSON.parse(interrupted).installed, { demo: ['codex'] });
    assert.deepEqual(await readFile(second), originals[1]);
    assert.equal((await git(['rev-parse', 'main'], remote)).stdout, head);

    if (manualEdit) {
      const userBytes = Buffer.concat([interrupted, Buffer.from('\n')]);
      await writeFile(first, userBytes);
      await assert.rejects(cli('sync', '--no-pull'), { code: 1, stderr: /Matrix assignment recovery found changes/ });
      assert.deepEqual(await readFile(first), userBytes);
      assert.equal((await git(['rev-parse', 'main'], remote)).stdout, head);
      await writeFile(first, interrupted);
    }

    await cli('sync', '--no-pull');
    assert.deepEqual(await Promise.all([first, second, report].map(bytes)), originals);
    if (shape === 'legacy') assert.equal((await stat(first)).mode & 0o777, 0o600);
    assert.equal((await git(['rev-parse', 'main'], remote)).stdout, head);
    await assert.rejects(readFile(path.join(vaultPath, '.git/skillsync/references/matrix-assignments.json')), { code: 'ENOENT' });

    assert.match((await edit()).stdout, /Matrix changes saved/);
    for (const deviceId of ['worker', 'worker-b']) {
      const published = JSON.parse((await git(['show', `main:devices/${deviceId}.json`], remote)).stdout);
      assert.deepEqual(published.installed, { demo: ['codex'] });
      if (deviceId === 'worker' && shape === 'legacy') assert.deepEqual(published.global_installed, ['another']);
    }
  });
}
