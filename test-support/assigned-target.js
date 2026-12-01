import path from 'node:path';

import { addTarget, installSkill } from '../src/core/device.js';
import { rebuildRegistry } from '../src/core/registry.js';
import { makeSkill } from './skill.js';

export async function seedAssignedTarget(root, {
  deviceId = 'local',
  targetDirectory = 'target',
  skills,
  assigned = Object.keys(skills),
  mode,
  autoImport,
}) {
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, targetDirectory);
  const options = { vaultPath, deviceId };
  for (const [name, markdown] of Object.entries(skills)) {
    await makeSkill(path.join(vaultPath, 'skills'), name, markdown);
  }
  await rebuildRegistry(vaultPath);
  await addTarget({ ...options, name: 'codex', targetPath, mode, autoImport });
  for (const skillName of assigned) await installSkill({ ...options, skillName, targets: ['codex'] });
  return { vaultPath, targetPath, options };
}
