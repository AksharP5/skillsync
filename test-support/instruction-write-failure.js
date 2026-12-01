import assert from 'node:assert/strict';

import { scopedMock } from './scoped-fs-mock.js';

export async function assertPartialInstructionWriteFails(t, matches, operation, bytes = 7) {
  const failure = Object.assign(new Error('Simulated full instructions filesystem'), { code: 'ENOSPC' });
  let injected = false;
  await scopedMock(t, 'writeFile', async (write, file, data, ...args) => {
    if (!injected && await matches(file)) {
      injected = true;
      await write(file, Buffer.from(data).subarray(0, bytes), ...args);
      throw failure;
    }
    return write(file, data, ...args);
  }, () => assert.rejects(operation, (error) => error === failure));
}
