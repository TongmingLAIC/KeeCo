import { describe, expect, it, vi } from 'vitest';
import {
  providersApi,
  type ModelProtocol,
  type ProviderProtocolCheckEvidence,
  type ProviderView
} from '@keeco/shared/api';
import { buildProviderMutation, latestProtocolCheck, protocolCheckState } from './EndpointsPage';
import { providerCreateSchema, providerUpdateSchema } from '@keeco/model-gateway';

const provider: ProviderView = {
  id: 'Provider0001',
  tenantId: 'Tenant123456',
  providerKey: 'zai-official',
  name: '智谱官方',
  baseUrl: 'https://provider.example/v1',
  rpmLimit: 60,
  tpmLimit: 60000,
  spendLimitMicros: null,
  status: 'active',
  hasCredential: true,
  credentialStatus: 'ok',
  updatedAt: '2026-07-16T08:00:00Z'
};

const check = (
  protocol: ModelProtocol,
  createdAt: string,
  status: ProviderProtocolCheckEvidence['status'] = 'passed'
): ProviderProtocolCheckEvidence => ({
  id: `${protocol}-${createdAt}`,
  providerId: provider.id,
  protocol,
  status,
  endpointPath: '/v1/responses',
  endpointExists: status === 'passed',
  statusCode: status === 'passed' ? 405 : 404,
  latencyMs: 12,
  failureKind: status === 'passed' ? '' : 'endpoint_not_found',
  providerUpdatedAt: '2026-07-16T08:00:00Z',
  createdAt
});

describe('supplier page boundaries', () => {
  it('uses the saved provider ID from the create and update responses for batch enablement', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: provider }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ data: { ...provider, name: 'Updated' } }))
      .mockResolvedValueOnce(Response.json({ results: [] }));
    try {
      const saved = await providersApi.create({
        name: provider.name,
        baseUrl: provider.baseUrl,
        apiKey: 'fixture'
      });
      expect(saved.id).toBe(provider.id);
      const edited = await providersApi.update(saved.id, { name: 'Updated' });
      expect(edited.name).toBe('Updated');
      const body = {
        providerId: edited.id,
        protocol: 'openai.chat' as const,
        teamId: 'team-a',
        upstreamModelIds: ['model-a']
      };
      await providersApi.enableModels(provider.tenantId, body);
      const [url, init] = fetch.mock.calls[2]!;
      expect(new URL(String(url), 'http://localhost').searchParams.get('enterpriseId')).toBe(
        provider.tenantId
      );
      expect(JSON.parse(String(init?.body))).toEqual(body);
    } finally {
      fetch.mockRestore();
    }
  });

  it.each([undefined, 0])('submits unlimited limits accepted by the API (%s)', (limit) => {
    const payload = buildProviderMutation({
      providerKey: 'deepseek',
      name: 'deepseek',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'test-only-key',
      rpmLimit: limit,
      tpmLimit: limit,
      spendLimitMicros: limit
    });
    expect(providerCreateSchema.parse(payload)).toMatchObject({
      rpmLimit: null,
      tpmLimit: null,
      spendLimitMicros: null
    });
    expect(providerUpdateSchema.parse({ ...payload, id: provider.id })).toMatchObject({
      rpmLimit: null,
      tpmLimit: null,
      spendLimitMicros: null
    });
  });

  it('submits a configured daily spend cap through the provider schema', () => {
    const payload = buildProviderMutation({
      providerKey: 'deepseek',
      name: 'deepseek',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'test-only-key',
      rpmLimit: 60,
      tpmLimit: 60000,
      spendLimitMicros: 1_000_000
    });
    expect(providerCreateSchema.parse(payload)).toMatchObject({
      rpmLimit: 60,
      tpmLimit: 60000,
      spendLimitMicros: 1_000_000
    });
    expect(providerUpdateSchema.parse({ ...payload, id: provider.id })).toMatchObject({
      spendLimitMicros: 1_000_000
    });
  });

  it('builds only channel fields and never includes model identity', () => {
    const payload = buildProviderMutation({
      providerKey: ' zai-official ',
      name: ' 智谱官方 ',
      baseUrl: ' https://provider.example/v1 ',
      apiKey: ' secret ',
      rpmLimit: 60,
      tpmLimit: 60000,
      spendLimitMicros: 2_500_000
    });
    expect(payload).toMatchObject({
      providerKey: 'zai-official',
      name: '智谱官方',
      baseUrl: 'https://provider.example/v1',
      rpmLimit: 60,
      tpmLimit: 60000,
      spendLimitMicros: 2_500_000
    });
    expect(payload).not.toHaveProperty('modelId');
    expect(payload).not.toHaveProperty('upstreamModelId');
    expect(payload).not.toHaveProperty('aliases');
    expect(payload).not.toHaveProperty('kind');
  });

  it('selects the latest check per protocol and marks old provider evidence stale', () => {
    const evidence = [
      check('openai.responses', '2026-07-16T08:10:00Z', 'failed'),
      check('openai.responses', '2026-07-16T08:20:00Z', 'passed')
    ];
    expect(latestProtocolCheck(evidence, 'openai.responses')?.status).toBe('passed');
    expect(protocolCheckState(provider, evidence[1])).toBe('passed');
    expect(
      protocolCheckState({ ...provider, updatedAt: '2026-07-16T09:00:00Z' }, evidence[1])
    ).toBe('stale');
  });
});
