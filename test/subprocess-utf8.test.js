import test from 'node:test';
import assert from 'node:assert/strict';

import { run } from '../src/core/git.js';

test('stdout and stderr preserve UTF-8 across every byte split on success and failure', async () => {
  const text = 'Aé漢𝄞\n';
  const length = Buffer.byteLength(text);
  const script = `
    const bytes = Buffer.from(${JSON.stringify(text)});
    (async () => {
      for (let split = 0; split <= bytes.length; split++) {
        for (const part of [bytes.subarray(0, split), bytes.subarray(split)]) {
          process.stdout.write(part);
          process.stderr.write(part);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      process.exitCode = Number(process.argv[1]);
    })();
  `;
  const output = text.repeat(length + 1);
  for (const code of [0, 7]) {
    const result = run(process.execPath, ['-e', script, String(code)], { timeoutMs: 5000 });
    if (code === 0) assert.deepEqual(await result, { code, stdout: output, stderr: output });
    else await assert.rejects(result, (error) => {
      assert.equal(error.stdout, output);
      assert.equal(error.stderr, output);
      assert.ok(error.message.endsWith(`failed (7)\n${output}`));
      return true;
    });
  }
});

test('run retains inherited stdio without captured streams', async () => {
  const result = await run(process.execPath, ['-e', 'process.exit(0)'], { inherit: true, timeoutMs: 5000 });
  assert.deepEqual(result, { stdout: '', stderr: '', code: 0 });
});
