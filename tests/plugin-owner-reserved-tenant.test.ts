import { expect, it } from 'vitest';
import { pluginOwnerKey, pluginOwnerSchema } from '@keeco/contracts';
import { pgPluginOwner, type PluginOwnerReader } from '@keeco/identity';

// Fresh web installs provision their bootstrap account into the reserved
// config-default tenant (runtime.tenantId, literal 'local'); every plugin
// endpoint resolves its owner through that tenant id.
function organizationTenantReader(tenantId: string, kind = 'organization'): PluginOwnerReader {
  return {
    async query(sql, values) {
      if (sql.includes('FROM identity_tenants') && values[0] === tenantId)
        return { rows: [{ kind }] };
      return { rows: [] };
    }
  };
}

it('resolves the reserved bootstrap tenant as the enterprise plugin owner', async () => {
  const owner = await pgPluginOwner(organizationTenantReader('local'), 'local');
  expect(owner).toEqual({ kind: 'enterprise', id: 'local' });
  expect(pluginOwnerKey(owner)).toBe('enterprise:local');
});

it('keeps the reserved literal out of every other owner kind', () => {
  expect(() => pluginOwnerSchema.parse({ kind: 'team', id: 'local' })).toThrow();
  expect(() => pluginOwnerSchema.parse({ kind: 'local-owner', id: 'local' })).toThrow();
  expect(() => pluginOwnerSchema.parse({ kind: 'platform', id: 'local' })).toThrow();
  expect(() => pluginOwnerSchema.parse({ kind: 'account', id: 'local' })).toThrow();
});

it('still rejects owner ids that are neither UUIDv7 nor the reserved literal', () => {
  for (const id of ['localhost', 'LOCAL', 'tenant-x', '00000000-0000-4000-8000-000000000000']) {
    expect(() => pluginOwnerSchema.parse({ kind: 'enterprise', id })).toThrow();
  }
});
