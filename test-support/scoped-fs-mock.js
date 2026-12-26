import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

export async function observeFileReads(t, observe, operation) {
  const mocks = [[fs, 'readFile'], [syncFs, 'readFileSync'], [syncFs, 'createReadStream']].map(([api, method]) => {
    const read = api[method];
    return t.mock.method(api, method, (file, ...args) => {
      observe(file);
      return read(file, ...args);
    });
  });
  syncBuiltinESMExports();
  try {
    return await operation();
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
}

export async function scopedMock(t, method, replacement, operation) {
  const api = method.endsWith('Sync') ? syncFs : fs;
  const original = api[method];
  const mock = t.mock.method(api, method, (...args) => replacement(original, ...args));
  syncBuiltinESMExports();
  try {
    return await operation();
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}
