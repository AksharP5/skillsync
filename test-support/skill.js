import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function writeSkill(directory, content) {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'SKILL.md'), content);
  return directory;
}

export function makeSkill(parent, name, content = '# Skill\n') {
  return writeSkill(path.join(parent, name), content);
}

export function writeNamedSkill(directory, name, content = '# Skill\n') {
  return writeSkill(directory, `---\nname: ${name}\n---\n${content}`);
}
