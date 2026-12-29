import { writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function writePromptPreload(directory, prompts, { setupStdin = 'process.stdin.isTTY = true;' } = {}) {
  await writeFile(path.join(directory, 'prompts.mjs'), prompts);
  await writeFile(path.join(directory, 'loader.mjs'), `export function resolve(specifier, context, nextResolve) {
  if (specifier === '@inquirer/prompts') {
    return { url: new URL('./prompts.mjs', import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`);
  const preload = path.join(directory, 'preload.mjs');
  await writeFile(preload, `import { Module } from 'node:module';
if (Module.registerHooks) {
  Module.registerHooks(await import('./loader.mjs'));
} else {
  Module.register('./loader.mjs', import.meta.url);
}
${setupStdin}
`);
  return preload;
}
