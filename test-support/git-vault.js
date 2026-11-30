import './git-environment.js';
import { git } from '../src/core/git.js';

export async function initGitVault(vaultPath, remote, runGit = git) {
  await runGit(['init', '--bare', '-b', 'main', remote]);
  await runGit(['init', '-b', 'main', vaultPath]);
}

export async function publishGitVault(vaultPath, remote, message, runGit = git) {
  await runGit(['add', '-A'], vaultPath);
  await runGit(['commit', '-m', message], vaultPath);
  await runGit(['remote', 'add', 'origin', remote], vaultPath);
  await runGit(['push', '-u', 'origin', 'main'], vaultPath);
}
