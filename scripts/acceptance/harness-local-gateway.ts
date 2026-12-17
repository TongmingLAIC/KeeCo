// Explicit qualification of a separately launched, authenticated local inference server.
// The temporary provider credential, model grant, usage, cookie and files live in the test schema.
import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { accountWorld, managementCookie } from '../../tests/helpers/account-world.js';

export interface HarnessQualificationProvider {
  model: { modelId: string; outputContinuationProtocol?: string | undefined };
  calls: { status: string; tokens: number | null; billingReceipts?: number }[];
  baseUrl: string;
  apiKey: string;
  refreshCalls?(): Promise<void>;
  close(): Promise<void>;
}

const configSchema = z.object({
  baseUrl: z.url(),
  modelId: z.string().trim().min(1),
  apiKey: z.string().min(16),
  contextLength: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  pricing: z.object({
    currency: z.string().min(1),
    inputPer1k: z.string().regex(/^\d+(\.\d+)?$/),
    outputPer1k: z.string().regex(/^\d+(\.\d+)?$/)
  })
});

export async function openLocalHarnessGateway(path: string): Promise<HarnessQualificationProvider> {
  const file = await open(path, 'r');
  const config = await (async () => {
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
        throw new Error('Private local model qualification config required');
      return configSchema.parse(JSON.parse(await file.readFile('utf8')));
    } finally {
      await file.close();
    }
  })();
  const origin = new URL(config.baseUrl);
  if (
    origin.protocol !== 'http:' ||
    origin.hostname !== '127.0.0.1' ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash
  )
    throw new Error('Dedicated loopback model endpoint required');
  const cleanup: (() => Promise<unknown>)[] = [];
  const close = async () => {
    const failures: unknown[] = [];
    for (const dispose of cleanup.splice(0).reverse()) {
      try {
        await dispose();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, 'Failed to clean isolated test gateway');
  };
  try {
    const tenantId = newEntityId();
    const {
      app,
      pool,
      identity,
      accounts,
      config: appConfig
    } = await accountWorld(cleanup, 'harness_gateway', {
      runtime: { tenantId },
      secrets: { masterKey: randomBytes(32).toString('base64') }
    });
    const email = 'harness@example.test',
      password = randomBytes(32).toString('hex');
    await identity.createUser({
      email,
      displayName: 'Harness qualification',
      password,
      roles: ['tenant_admin']
    });
    const login = await accounts.login({
      email,
      password,
      ip: null,
      userAgent: 'harness-qualification'
    });
    if (!login) throw new Error('Isolated gateway account login failed');
    const cookie = appConfig.identity.cookieName + '=' + login.token;
    const management = await managementCookie(app, cookie, password, tenantId);
    const post = async (url: string, payload: Record<string, unknown>, manage = false) => {
      const response = await app.inject({
        method: 'POST',
        url,
        payload,
        headers: manage
          ? { cookie: management, 'x-keeco-credential-audience': 'management' }
          : { cookie }
      });
      if (response.statusCode >= 300)
        throw new Error(`Qualification request ${url} returned ${response.statusCode}`);
      return response.json();
    };
    const provider = (
      await post(
        '/api/v1/model-providers',
        {
          providerKey: 'local-inference',
          name: 'Local inference',
          baseUrl: config.baseUrl,
          apiKey: config.apiKey
        },
        true
      )
    ).data;
    const model = (
      await post(
        '/api/v1/models',
        {
          providerId: provider.id,
          modelId: 'authorized-real-model',
          upstreamModelId: config.modelId,
          name: config.modelId,
          protocol: 'openai.chat',
          contextLength: config.contextLength,
          maxOutputTokens: config.maxOutputTokens,
          pricing: config.pricing
        },
        true
      )
    ).data;
    await post(
      '/api/v1/model-grants',
      { modelCatalogId: model.id, scope: 'tenant', subjectId: tenantId },
      true
    );
    const key = await post('/api/self/v1/gateway/api-keys', {
      name: 'Harness qualification',
      modelScope: [model.id],
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString()
    });
    cleanup.push(() => post('/api/self/v1/gateway/api-keys/delete?id=' + key.id, {}));
    const { token } = await post('/api/self/v1/gateway/api-keys/copy?id=' + key.id, {});
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const calls: HarnessQualificationProvider['calls'] = [];
    return {
      model: { modelId: `local-inference/${config.modelId}` },
      calls,
      baseUrl: address + '/api/llm/v1',
      apiKey: token,
      close,
      async refreshCalls() {
        const read = () =>
          pool.query<{
            status: string | null;
            tokens: number | null;
            reported: boolean | null;
            receipt: string | null;
          }>(
            `
          SELECT u.status, u.total_tokens AS tokens, (t.response_snapshot->>'usageReported')::boolean AS reported, u.id AS receipt
          FROM request_traces t LEFT JOIN usage_events u ON u.tenant_id=t.tenant_id AND u.request_id=t.request_id
          WHERE t.tenant_id=$1 AND t.model_catalog_id=$2 AND t.provider_id=$3 ORDER BY t.created_at,t.request_id`,
            [tenantId, model.id, provider.id]
          );
        let { rows } = await read();
        const deadline = Date.now() + 5_000;
        while (rows.some((row) => !row.receipt || row.reported === null) && Date.now() < deadline) {
          await delay(50);
          ({ rows } = await read());
        }
        calls.splice(
          0,
          calls.length,
          ...rows.map((row) => ({
            status: row.status ?? 'receipt_pending',
            tokens: row.reported ? Number(row.tokens) : null,
            billingReceipts: row.receipt ? 1 : 0
          }))
        );
      }
    };
  } catch (error) {
    await close();
    throw error;
  }
}
