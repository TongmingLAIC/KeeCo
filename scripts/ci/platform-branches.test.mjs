import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { countPlatformReads, runPlatformBranchCheck } from '../check-platform-branches.mjs';

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'keeco-platform-branches-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

test('counts process and node:os platform reads, not comments or unrelated members', () => {
  const reads = countPlatformReads(
    'a.ts',
    `
      import os, { platform as hostPlatform, arch } from 'node:os';
      // process.platform in a comment is not a read
      const a = process.platform === 'win32';
      const b = hostPlatform();
      const c = os.platform();
      const d = bundle.platform() + options.platform + arch();
    `
  );
  assert.equal(reads, 3);
});

test('a new reader, a higher count and an over-stated record each fail', async (t) => {
  const root = fixture(t, {
    'apps/api/src/adapter.ts': `export const windows = process.platform === 'win32';\n`,
    'apps/api/src/handler.ts': `export const mac = process.platform === 'darwin';\n`,
    'apps/api/src/handler.test.ts': `export const linux = process.platform === 'linux';\n`,
    'packages/storage/src/store.ts': `export const a = process.platform;\nexport const b = process.platform;\n`,
    'packages/storage/dist/store.js': `export const a = process.platform;\n`
  });

  const exact = await runPlatformBranchCheck(root, {
    'apps/api/src/adapter.ts': 1,
    'apps/api/src/handler.ts': 1,
    'packages/storage/src/store.ts': 2
  });
  assert.deepEqual(exact.failures, []);

  const drifted = await runPlatformBranchCheck(root, {
    'apps/api/src/adapter.ts': 2,
    'packages/storage/src/store.ts': 1,
    'packages/storage/src/removed.ts': 1
  });
  assert.deepEqual(drifted.failures.map((failure) => failure.split(' ')[0]).sort(), [
    'apps/api/src/adapter.ts',
    'apps/api/src/handler.ts',
    'packages/storage/src/removed.ts',
    'packages/storage/src/store.ts'
  ]);
});
