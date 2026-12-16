import { describe, expect, it } from 'vitest';
import { scopeCatalogRows } from './modelCatalogScope';

const rows = [
  { id: 'a', tenantId: 'tenant-a' },
  { id: 'b', tenantId: 'tenant-b' }
];

describe('scopeCatalogRows', () => {
  it('keeps every row when the console scope matches the principal tenant', () => {
    expect(scopeCatalogRows(rows, 'tenant-a', 'tenant-a')).toEqual(rows);
  });

  it('drops rows the detail route cannot resolve across tenant scopes', () => {
    expect(scopeCatalogRows(rows, 'tenant-b', 'tenant-a')).toEqual([
      { id: 'b', tenantId: 'tenant-b' }
    ]);
  });

  it('does not filter without a route tenant', () => {
    expect(scopeCatalogRows(rows, undefined, 'tenant-a')).toEqual(rows);
  });
});
