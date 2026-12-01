import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

export async function scopedMock(t, method, replacement, operation) {
  const original = fs[method];
  const mock = t.mock.method(fs, method, (...args) => replacement(original, ...args));
  syncBuiltinESMExports();
  try {
    return await operation();
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}
