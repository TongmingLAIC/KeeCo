import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { createGovernedAdHocModelCall } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import {
  createModelProviderFetch,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  type GatewayTraceRecord
} from '@keeco/model-gateway';
import { QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { InMemoryUsageStore, UsageMeter } from '@keeco/usage';

async function governedProvider(baseUrl: string) {
  const tenantId = newEntityId();
  const userId = newEntityId();
  const actor = { tenantId, userId, admin: false, managementScope: 'own' as const };
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const fetchImpl = createModelProviderFetch({ allowPrivate: true, reuseModelTransport: true });
  const catalog = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl }),
    policy
  );
  const provider = await catalog.createProvider(actor, {
    providerKey: 'custom',
    name: 'Fixture',
    baseUrl,
    apiKey: 'fixture-only'
  });
  const model = await catalog.createModel(actor, {
    providerId: provider.id,
    modelId: 'fixture',
    upstreamModelId: 'fixture',
    name: 'Fixture',
    protocol: 'openai.chat',
    contextLength: 4096,
    maxOutputTokens: 128
  });
  const goalId = newEntityId();
  const sessionId = newEntityId();
  const runId = newEntityId();
  const usage = new InMemoryUsageStore();
  const traces: GatewayTraceRecord[] = [];
  const quotaGuard = new QuotaGuard(createInMemoryRateWindows());
  const reservations = quotaGuard.reservations!;
  const reserve = vi.spyOn(reservations, 'reserve');
  const call = createGovernedAdHocModelCall({
    store,
    credentials,
    policy,
    fetchImpl,
    quotaGuard,
    usageMeter: new UsageMeter(usage, { pricingFor: async () => null }),
    traceSink: {
      async write(record) {
        traces.push(record);
      }
    },
    goalBudget: async () => ({ tenantId, goalId, maxTokens: 50000 })
  });
  const generate = () =>
    call({
      tenantId,
      userId,
      modelIdentifier: model.id,
      generate: { transcript: [{ role: 'user', content: 'test' }], tools: [], stream: false },
      modelOrigin: {
        sessionId,
        runId,
        callId: newEntityId(),
        attemptId: newEntityId(),
        generation: 1,
        bindingDigest: 'parent-binding',
        principal: {
          tenantId,
          workspaceId: 'personal',
          subjectId: userId,
          subjectKind: 'user',
          source: 'automation'
        },
        modelIdentifier: 'parent-model',
        modelCatalogId: null,
        modelSemanticDigest: null,
        agentReleaseId: null,
        tool: null
      }
    });
  const bucket = `goal:${goalId}:tokens`;
  return { generate, tenantId, traces, usage, reservations, reserve, bucket };
}

it('reuses connections and accounts for disconnects without replaying inference', async () => {
  const requests: Socket[] = [];
  let connections = 0;
  const server = createServer((req, res) => {
    req.on('end', () => {
      requests.push(req.socket);
      if (requests.length === 4) {
        req.socket.destroy();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        })
      );
    });
    req.resume();
  });
  server.on('connection', () => connections++);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const port = (server.address() as AddressInfo).port;
    const f = await governedProvider(`http://127.0.0.1:${port}/v1`);
    await expect(f.generate()).resolves.toMatchObject({ content: 'ok' });
    await expect(f.generate()).resolves.toMatchObject({ content: 'ok' });
    expect(connections).toBe(1);
    expect(requests[1]).toBe(requests[0]);

    const closed = once(requests[0]!, 'close');
    requests[0]!.end();
    await closed;
    await expect(f.generate()).resolves.toMatchObject({ content: 'ok' });
    await expect(f.generate()).rejects.toMatchObject({
      code: 'provider_unreachable',
      retryable: false
    });
    expect(connections).toBe(2);
    expect(requests).toHaveLength(4);
    expect(requests[3]).toBe(requests[2]);

    const rows = await f.usage.list(f.tenantId);
    const success = { status: 'succeeded', usage: { totalTokens: 5 } };
    expect(rows).toMatchObject([
      success,
      success,
      success,
      { status: 'failed', errorCode: 'usage_unavailable' }
    ]);
    expect(new Set(rows.map((r) => r.requestId)).size).toBe(requests.length);
    expect(f.traces).toMatchObject(
      rows.flatMap(({ requestId, status }) => [
        { requestId, status: 'started' },
        {
          requestId,
          status,
          responseSummary: { dispatched: true, usageReported: status === 'succeeded' }
        }
      ])
    );
    const holds = f.reserve.mock.calls.filter(([entry]) => entry.bucket === f.bucket);
    expect(holds).toHaveLength(requests.length);
    expect(await f.reservations.usage!(f.tenantId, f.bucket)).toMatchObject({
      charged: 15,
      reserved: 4096 + 128
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
