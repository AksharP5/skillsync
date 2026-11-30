import './git-environment.js';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../src/core/git.js';

export async function initGitVault(vaultPath, remote, runGit = git) {
  await runGit(['init', '--bare', '-b', 'main', remote]);
  await runGit(['init', '-b', 'main', vaultPath]);
}

export async function publishGitVault(vaultPath, remote, message, runGit = git) {
  await runGit(['add', '-A'], vaultPath);
  await runGit(['commit', '-m', message], vaultPath);
  await trackMain(vaultPath, remote, runGit);
}

// Some CLI suites start with only a README in the commit and a bare remote's default HEAD.
export async function seedReadmeVault(vaultPath, remote, message = 'initial vault') {
  await mkdir(path.dirname(vaultPath), { recursive: true });
  await git(['init', '--bare', remote]);
  await git(['init', vaultPath]);
  await writeFile(path.join(vaultPath, 'README.md'), '# Test vault\n');
  await git(['add', 'README.md'], vaultPath);
  await git(['commit', '-m', message], vaultPath);
  await git(['branch', '-M', 'main'], vaultPath);
  await trackMain(vaultPath, remote, git);
}

async function trackMain(vaultPath, remote, runGit) {
  await runGit(['remote', 'add', 'origin', remote], vaultPath);
  await runGit(['push', '-u', 'origin', 'main'], vaultPath);
}
