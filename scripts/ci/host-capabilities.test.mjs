import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  countHostProbes,
  readHostCapabilityTable,
  replacedCapabilityFailures,
  runHostCapabilityCheck
} from '../check-host-capabilities.mjs';

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'keeco-host-capabilities-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

const page = `
  import { hasMobileNativeCarrier } from '@keeco/shared/api/mobileNativeTransport';
  // hasMobileNativeCarrier() and 'local-owner' in a comment are not reads
  export const a = hasMobileNativeCarrier();
  export const b = user?.kind === 'local-owner';
  export const c = \`local-owner:\${id}\`;
`;

test('counts carrier calls and principal kind literals outside their owners', () => {
  assert.equal(countHostProbes('src/client/app/Page.tsx', page), 2);
  assert.equal(countHostProbes('src/client/shared/api/transport.ts', page), 0);
  assert.equal(countHostProbes('src/client/shared/host/hostCapabilities.ts', page), 0);
  assert.equal(countHostProbes('src/client/shared/auth/subject.ts', page), 1);
});

test('a new reader, a higher count and an over-stated record each fail', async (t) => {
  const root = fixture(t, {
    'src/client/app/Page.tsx': page,
    'src/client/app/Page.test.tsx': page,
    'src/client/app/queryClient.ts': `export const mode = hasMobileNativeCarrier();\n`,
    'packages/plugins/src/modules/memory/client/Memory.tsx': page,
    'packages/plugins/src/modules/memory/host/store.ts': page
  });

  const exact = await runHostCapabilityCheck(root, {
    'src/client/app/Page.tsx': 2,
    'src/client/app/queryClient.ts': 1,
    'packages/plugins/src/modules/memory/client/Memory.tsx': 2
  });
  assert.deepEqual(exact.failures, []);

  const drifted = await runHostCapabilityCheck(root, {
    'src/client/app/Page.tsx': 1,
    'src/client/app/queryClient.ts': 2,
    'src/client/app/removed.ts': 1
  });
  assert.deepEqual(drifted.failures.map((failure) => failure.split(' ')[0]).sort(), [
    'packages/plugins/src/modules/memory/client/Memory.tsx',
    'src/client/app/Page.tsx',
    'src/client/app/queryClient.ts',
    'src/client/app/removed.ts'
  ]);
});

test('a module replaced in the mobile UI needs its capability absent on mobile', () => {
  const table = readHostCapabilityTable(`
    export const HOST_CAPABILITIES = {
      web: { codeEditor: true, workflowCanvas: true },
      mobile: { codeEditor: false, workflowCanvas: true }
    } as const satisfies Record<string, Record<string, boolean>>;
  `);
  assert.deepEqual(table.mobile, { codeEditor: false, workflowCanvas: true });
  const failures = replacedCapabilityFailures(table, [
    { original: 'Editor.tsx', capability: 'codeEditor' },
    { original: 'Canvas.tsx', capability: 'workflowCanvas' },
    { original: 'Other.tsx', capability: 'missing' }
  ]);
  assert.deepEqual(
    failures.map((failure) => failure.split(' ')[0]),
    ['Canvas.tsx', 'Other.tsx']
  );
});
