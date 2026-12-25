import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  collectKernelBoundary,
  raisedTotals,
  runKernelBoundaryCheck
} from '../check-kernel-boundary.mjs';

const manifest = (name, tier, dependencies) =>
  JSON.stringify({ name: `@keeco/${name}`, keeco: { tier }, dependencies });
const files = {
  'packages/contracts/package.json': manifest('contracts', 'contract'),
  'packages/contracts/src/index.ts': `export const vendors = ['lark-suite'];\n`,
  'packages/session/package.json': manifest('session', 'kernel'),
  'packages/session/src/index.ts': `// notes.create and Lark Suite in a comment
import { notes } from '@keeco/plugins/composition/bindings';
import { parse } from '@keeco/document';
const sql = 'CREATE TABLE IF NOT EXISTS sessions (id text)';
const read = \`SELECT * FROM plugin_notes JOIN sessions\`;
if (operation === 'notes.create' || operation === 'notes.create') openLarkSuite();\n`,
  'packages/document/package.json': manifest('document', 'domain'),
  'packages/document/src/index.ts': `export const parse = 1;\n`,
  'packages/plugins/package.json': manifest('plugins', 'domain'),
  'packages/plugins/src/modules/notes/keeco.yaml': `kind: Plugin
metadata: { name: notes, title: Notes, section: system }
spec: { operations: { notes.create: { availability: host }, notes.read: {} } }\n`,
  'packages/plugins/src/modules/lark-suite/keeco.yaml': `kind: Plugin
metadata: { name: lark-suite, title: Lark, section: apps }\n`,
  'packages/plugins/src/modules/notes/store.ts': `import type { Pool } from 'pg';
import { readFile } from 'node:fs/promises';
const sql = ['CREATE TABLE plugin_notes (id text)', 'UPDATE sessions SET title = $1'];\n`,
  'apps/api/src/index.ts': `import { catalog } from '@keeco/plugins/catalog';
import { bindings } from '@keeco/plugins/composition/bindings';
import { page } from '@keeco/plugins/composition/libraries/pages/index.js';\n`
};
const record = {
  dependencies: {
    'packages/session/src/index.ts': {
      '@keeco/document': 1,
      '@keeco/plugins/composition/bindings': 1
    },
    'apps/api/src/index.ts': { '@keeco/plugins/libraries/pages': 1 }
  },
  operations: { 'packages/session/src/index.ts': { notes: 1 } },
  vendors: {
    'packages/contracts/src/index.ts': { 'lark-suite': 1 },
    'packages/session/src/index.ts': { 'lark-suite': 1 }
  },
  tables: { 'packages/session/src/index.ts': { plugin_notes: 1 } },
  hostHandled: { 'packages/plugins/src/modules/notes/keeco.yaml': { operations: 1 } },
  resources: { 'packages/plugins/src/modules/notes': { database: 1, 'file system': 1 } },
  kernelTables: { 'packages/plugins/src/modules/notes/store.ts': { sessions: 1 } }
};

function fixture(t, changes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'keeco-kernel-boundary-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries({ ...files, ...changes })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

test('every crossing is recorded once, and nothing else', async (t) => {
  const { found, failures } = await collectKernelBoundary(fixture(t));
  assert.deepEqual(failures, []);
  assert.deepEqual(found, record);
});

test('a new crossing fails and cannot be recorded; a moved one can', async (t) => {
  const path = 'packages/session/src/notes.ts';
  const source = `const all = 'SELECT id FROM plugin_notes';\n`;
  const added = await runKernelBoundaryCheck(fixture(t, { [path]: source }), record);
  assert.deepEqual(added.failures, [
    `${path}: tables: plugin_notes 1, recorded 0; only the owning plugin reads and writes its tables`
  ]);
  assert.deepEqual(raisedTotals(added.found, record), ['tables: plugin_notes grew from 1 to 2']);

  const moved = await runKernelBoundaryCheck(
    fixture(t, {
      [path]: source,
      'packages/session/src/index.ts': files['packages/session/src/index.ts'].replace(
        'plugin_notes JOIN',
        'plugin_notes_view JOIN'
      )
    }),
    record
  );
  assert.equal(moved.failures.length, 2);
  assert.match(moved.failures.join('\n'), /index\.ts: tables: .* lower the record with --update/);
  assert.deepEqual(raisedTotals(moved.found, record), []);
});

test('a package names its layer, and a contract stays free of the kernel', async (t) => {
  const { failures } = await collectKernelBoundary(
    fixture(t, {
      'packages/contracts/package.json': manifest('contracts', 'contract', {
        '@keeco/session': '0.1.0'
      }),
      'packages/contracts/src/session.ts': `export type { Session } from '@keeco/session';\n`,
      'packages/document/package.json': manifest('document')
    })
  );
  assert.deepEqual(failures.sort(), [
    'packages/contracts/package.json is a contract and must not depend on @keeco/session',
    'packages/contracts/src/session.ts is in a contract and must not import @keeco/session',
    'packages/document/package.json must name its layer in keeco.tier: contract, kernel, domain'
  ]);
});
