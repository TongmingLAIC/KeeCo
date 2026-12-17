/**
 * The list and the detail drawer must resolve models under the same tenant
 * scope. A management session can name a tenant the signed-in principal does
 * not belong to; the catalog list still uses the principal tenant, while the
 * detail route uses the console tenant. Filtering here keeps rows that the
 * detail route cannot open out of the table.
 */
export function scopeCatalogRows<T extends { tenantId: string }>(
  rows: readonly T[],
  routeTenantId: string | undefined,
  principalTenantId: string | undefined
): T[] {
  if (!routeTenantId || !principalTenantId || routeTenantId === principalTenantId) return [...rows];
  return rows.filter((row) => row.tenantId === routeTenantId);
}
