import { describe, expect, it } from 'vitest';
import { buildTenantNavigation } from '@keeco/plugins/tenant-console/client/navigation';

describe('Plugin navigation', () => {
  it('keeps the tenant scope in a safe query while exposing one stable page route', () => {
    const item = buildTenantNavigation('tenant-a').find((candidate) => candidate.key === 'plugins');
    expect(item).toMatchObject({
      group: 'agent-apps',
      i18nKey: 'nav.tenant.plugins',
      fallbackLabel: '插件'
    });
    expect(item?.to).toBe('/tenant/plugins?tid=tenant-a');
  });
});
