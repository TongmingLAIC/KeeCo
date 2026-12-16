import { describe, expect, it } from 'vitest';
import {
  buildGatewayTraceQueryParams,
  failedTraceModelConfigPath
} from './GatewayRequestTracesPage';

describe('buildGatewayTraceQueryParams', () => {
  it('sends the requested server page instead of a fixed record limit', () => {
    const params = buildGatewayTraceQueryParams(
      {
        keyword: '20260715154225GF4T2R6X8K9M',
        agentId: '',
        gatewayRevision: '',
        gatewayInstance: 'all',
        status: 'all',
        callerType: 'all'
      },
      { page: 3, pageSize: 20 }
    );

    expect(params).toMatchObject({
      page: 3,
      pageSize: 20,
      requestId: '20260715154225GF4T2R6X8K9M'
    });
    expect(params).not.toHaveProperty('limit');
  });
});

describe('failedTraceModelConfigPath', () => {
  it('links failed traces with a catalog id to model config', () => {
    expect(
      failedTraceModelConfigPath('TenantA', {
        status: 'failed',
        statusCode: 500,
        modelCatalogId: 'catalog-1'
      } as never)
    ).toBe('/tenant/models?tid=TenantA&id=catalog-1');
  });

  it('skips successful traces', () => {
    expect(
      failedTraceModelConfigPath('TenantA', {
        status: 'succeeded',
        statusCode: 200,
        modelCatalogId: 'catalog-1'
      } as never)
    ).toBeUndefined();
  });
});
