import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditRouting, routingDeclarations } from './harness-routing-audit.mjs';

test('shipped operation declarations introduce no new routing issues', () => {
  const { added } = auditRouting(routingDeclarations());
  assert.deepEqual(added, []);
});

const operations = () =>
  Array.from({ length: 8 }, (_, i) => ({
    id: 'op' + i,
    title: '查找' + i,
    description: 'Look up ' + i
  }));

test('reordering and fixes are allowed, replacing collisions or moving issues is not', () => {
  const capabilities = operations();
  capabilities[0].title = 'op0';
  capabilities[1].description = capabilities[0].description;
  const module = { id: 'records', capabilities };
  const { issues } = auditRouting([module], []);
  assert.deepEqual(issues, ['description records/op0 op1', 'groups records', 'title records/op0']);
  assert.deepEqual(
    auditRouting([{ ...module, capabilities: capabilities.toReversed() }], issues).issues,
    issues
  );
  const clean = {
    ...module,
    capabilities: operations(),
    capabilityGroups: [{ id: 'search', capabilities: ['op0'] }]
  };
  const fixed = auditRouting([clean], issues);
  assert.deepEqual(fixed.added, []);
  assert.deepEqual(fixed.resolved, issues);
  clean.capabilities[2].title = 'op2';
  clean.capabilities[2].description = capabilities[1].description;
  assert.deepEqual(auditRouting([clean], issues).added, [
    'description records/op0 op2',
    'title records/op2'
  ]);
});

test('measures localized titles and UTF-8 definition bytes without changing admission', () => {
  const capabilities = operations().slice(0, 2);
  for (const [i, row] of capabilities.entries()) {
    row.input = { type: 'object' };
    row.description = '读取';
    const size = Buffer.byteLength(
      JSON.stringify({ name: row.id, description: row.description, parameters: row.input })
    );
    row.description += 'x'.repeat(8192 + i - size);
  }
  const publicActions = [{ id: 'op0', translations: { en: { title: 'Search' } } }];
  const { counts, issues } = auditRouting([{ id: 'records', capabilities, publicActions }], []);
  assert.deepEqual(issues, []);
  assert.equal(counts.missingChineseTitle, 0);
  assert.equal(counts.missingEnglishTitle, 1);
  assert.equal(counts.withInput, 2);
  assert.equal(counts.definitionOver8KiB, 1);
});
