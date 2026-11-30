import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

export async function tempDir() {
  const directory = await mkdtemp(path.join(tmpdir(), 'skillsync-test-'));
  after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  return directory;
}
