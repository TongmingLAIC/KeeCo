import { describe, expect, it } from 'vitest';
import {
  buildProviderMutation,
  isHttpOrHttpsUrl,
  protocolEvidencePresentation,
  providerDirectoryProtocolLabel,
  providerFormAfterFailedSave,
  providerFormFromSaved,
  providerModelDraftSearchParams,
  protocolsNeedingAutomaticCheck,
  redactProviderSecret,
  verifyDeclaredProviderProtocols,
  type ProtocolCheckState
} from './ProvidersPage';
import type { ProviderProtocolCheckEvidence, ProviderView } from '@keeco/shared/api';

describe('isHttpOrHttpsUrl', () => {
  it('accepts http(s) and rejects typo schemes that Ant Design url type would allow', () => {
    expect(isHttpOrHttpsUrl('https://api.sophnet.com')).toBe(true);
    expect(isHttpOrHttpsUrl('http://api.example.com/v1')).toBe(true);
    expect(isHttpOrHttpsUrl('hhhttps://www.sophnet.com/api/open-ai')).toBe(false);
    expect(isHttpOrHttpsUrl('ftp://files.example.com')).toBe(false);
    expect(isHttpOrHttpsUrl('not-a-url')).toBe(false);
  });
});

describe('providerModelDraftSearchParams', () => {
  it('builds an encoded channel-model creation draft from a discovered model', () => {
    const params = providerModelDraftSearchParams('Provider1234', {
      id: 'glm/5.2 preview',
      displayName: 'GLM-5.2 预览版',
      contextLength: 1_000_000
    });

    expect(params.get('provider')).toBe('Provider1234');
    expect(params.get('create')).toBe('provider-model');
    expect(params.get('upstreamModelId')).toBe('glm/5.2 preview');
    expect(params.get('upstreamModelName')).toBe('GLM-5.2 预览版');
    expect(params.get('contextLength')).toBe('1000000');
  });

  it('uses the upstream model ID as the name and omits an unavailable context window', () => {
    const params = providerModelDraftSearchParams('Provider1234', {
      id: 'deepseek-chat'
    });

    expect(params.get('upstreamModelName')).toBe('deepseek-chat');
    expect(params.has('contextLength')).toBe(false);
  });
});

describe('verifyDeclaredProviderProtocols', () => {
  it('checks every declared protocol once and does not infer fallback protocols', async () => {
    const calls: Array<{ providerId: string; protocol: string }> = [];

    const outcomes = await verifyDeclaredProviderProtocols(
      'Provider1234',
      ['openai.responses', 'anthropic.messages', 'openai.responses'],
      async (providerId, protocol) => {
        calls.push({ providerId, protocol });
        if (protocol === 'anthropic.messages') {
          throw new Error('endpoint not found');
        }
        return { protocol };
      }
    );

    expect(calls).toEqual([
      { providerId: 'Provider1234', protocol: 'openai.responses' },
      { providerId: 'Provider1234', protocol: 'anthropic.messages' }
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'rejected']);
  });
});

describe('protocolsNeedingAutomaticCheck', () => {
  const now = Date.parse('2026-07-17T08:00:00.000Z');
  const provider = {
    status: 'active' as const,
    updatedAt: '2026-07-17T07:50:00.000Z'
  };
  const protocols = [
    'openai.chat',
    'openai.responses',
    'anthropic.messages',
    'openai.embeddings'
  ] as const;

  it('refreshes missing, stale, and expired evidence without rechecking fresh evidence', () => {
    expect(
      protocolsNeedingAutomaticCheck(
        provider,
        [
          {
            id: 'fresh',
            providerId: 'Provider1234',
            protocol: 'openai.chat',
            status: 'passed',
            endpointPath: '/v1/chat/completions',
            endpointExists: true,
            statusCode: 200,
            latencyMs: 12,
            failureKind: '',
            providerUpdatedAt: provider.updatedAt,
            createdAt: '2026-07-17T07:59:45.000Z'
          },
          {
            id: 'expired',
            providerId: 'Provider1234',
            protocol: 'openai.responses',
            status: 'passed',
            endpointPath: '/v1/responses',
            endpointExists: true,
            statusCode: 200,
            latencyMs: 18,
            failureKind: '',
            providerUpdatedAt: provider.updatedAt,
            createdAt: '2026-07-17T07:55:00.000Z'
          },
          {
            id: 'stale',
            providerId: 'Provider1234',
            protocol: 'anthropic.messages',
            status: 'passed',
            endpointPath: '/v1/messages',
            endpointExists: true,
            statusCode: 200,
            latencyMs: 20,
            failureKind: '',
            providerUpdatedAt: '2026-07-17T07:40:00.000Z',
            createdAt: '2026-07-17T07:59:50.000Z'
          }
        ],
        protocols,
        now,
        60_000
      )
    ).toEqual(['openai.responses', 'anthropic.messages', 'openai.embeddings']);
  });

  it('does not issue background checks for a disabled provider', () => {
    expect(
      protocolsNeedingAutomaticCheck(
        { ...provider, status: 'disabled' },
        [],
        protocols,
        now,
        60_000
      )
    ).toEqual([]);
  });
});

function evidence(patch: Partial<ProviderProtocolCheckEvidence>): ProviderProtocolCheckEvidence {
  return {
    id: 'evidence-1',
    providerId: 'Provider1234',
    protocol: 'openai.chat',
    status: 'passed',
    endpointPath: '/chat/completions',
    endpointExists: true,
    statusCode: 400,
    latencyMs: 238,
    failureKind: '',
    providerUpdatedAt: '2026-11-05T02:00:00.000Z',
    createdAt: '2026-11-05T02:24:00.000Z',
    ...patch
  };
}

describe('provider results stay separate', () => {
  it('shows protocol evidence without treating a failed check as a missing list', () => {
    const passed = protocolEvidencePresentation('passed', evidence({}));
    expect(passed.conclusion).toBe('接口存在');
    expect(passed.tone).toBe('default');
    expect(passed.http).toMatch(/^HTTP 400 · 238 ms · \d{2}-\d{2} \d{2}:24$/);

    const rejected = protocolEvidencePresentation(
      'failed',
      evidence({
        protocol: 'openai.responses',
        status: 'failed',
        statusCode: 401,
        latencyMs: 182,
        failureKind: 'authentication_failed'
      })
    );
    expect(rejected).toMatchObject({
      conclusion: '接口存在 · 凭据未通过',
      tone: 'error'
    });
    expect(rejected.http).toContain('HTTP 401 · 182 ms');

    expect(
      protocolEvidencePresentation(
        'failed',
        evidence({
          protocol: 'openai.embeddings',
          status: 'failed',
          endpointExists: false,
          statusCode: 404,
          latencyMs: 205,
          failureKind: 'endpoint_not_found'
        })
      ).conclusion
    ).toBe('未发现接口');
    expect(protocolEvidencePresentation('unverified').conclusion).toBe('未检测');
    expect(protocolEvidencePresentation('stale', evidence({})).conclusion).toBe(
      '配置已变更，需重检'
    );
  });

  it('keeps recorded failures visible as evidence instead of an error summary', () => {
    const states: ProtocolCheckState[] = ['passed', 'failed', 'unverified'];
    expect(
      providerDirectoryProtocolLabel({
        loadError: false,
        loading: false,
        status: 'active',
        states,
        checkedCount: 3
      })
    ).toEqual({ label: '查看 3 项', tone: 'link' });
    expect(
      providerDirectoryProtocolLabel({
        loadError: false,
        loading: false,
        status: 'active',
        states: ['stale'],
        checkedCount: 1
      }).label
    ).toBe('需重检');
    expect(
      providerDirectoryProtocolLabel({
        loadError: true,
        loading: false,
        status: 'active',
        states: [],
        checkedCount: 0
      })
    ).toEqual({ label: '读取失败', tone: 'error' });
    expect(
      providerDirectoryProtocolLabel({
        loadError: false,
        loading: false,
        status: 'disabled',
        states: [],
        checkedCount: 0
      }).label
    ).toBe('历史记录');
  });

  it('masks a saved credential and keeps non-secret fields after a failed save', () => {
    const saved = providerFormFromSaved({
      id: 'Provider1234',
      tenantId: 'Tenant1234',
      providerKey: 'cloud-primary',
      name: '云端主供',
      baseUrl: 'https://api.example.org/v1',
      rpmLimit: 600,
      tpmLimit: 120000,
      spendLimitMicros: 5_000_000,
      status: 'active',
      hasCredential: true,
      credentialStatus: 'ok',
      apiKeyPreview: 'sk***ey'
    } satisfies ProviderView);
    expect(saved.apiKey).toBe('');
    expect(saved).not.toHaveProperty('apiKeyPreview');
    expect(saved.name).toBe('云端主供');
    expect(saved.spendLimitMicros).toBe(5_000_000);

    const retained = providerFormAfterFailedSave({
      providerKey: 'cloud-primary',
      name: '云端主供',
      baseUrl: 'https://api.example.org/v1',
      apiKey: 'sk-live-secret-value',
      rpmLimit: 600,
      tpmLimit: 120000,
      spendLimitMicros: 5_000_000,
      status: 'active'
    });
    expect(retained.apiKey).toBe('');
    expect(retained).toMatchObject({
      name: '云端主供',
      baseUrl: 'https://api.example.org/v1',
      rpmLimit: 600,
      tpmLimit: 120000,
      spendLimitMicros: 5_000_000,
      status: 'active'
    });
    expect(
      redactProviderSecret('上游拒绝了密钥 sk-live-secret-value', 'sk-live-secret-value')
    ).toBe('上游拒绝了密钥');
  });
});

describe('buildProviderMutation spend ceiling', () => {
  const base = {
    providerKey: 'cloud-primary',
    name: '云端主供',
    baseUrl: 'https://api.example.org/v1',
    apiKey: 'sk-live'
  };

  it('sends the daily spend ceiling as a positive integer', () => {
    expect(buildProviderMutation({ ...base, spendLimitMicros: 5_000_000 }).spendLimitMicros).toBe(
      5_000_000
    );
  });

  it('treats 0 as unlimited and clears the ceiling with null, never by omitting it', () => {
    const cleared = buildProviderMutation({ ...base, spendLimitMicros: 0 });
    expect(cleared.spendLimitMicros).toBeNull();
    expect(cleared).toHaveProperty('spendLimitMicros');
  });
});
