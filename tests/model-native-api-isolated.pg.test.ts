import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { DEFAULT_MAX_TOKENS } from '@keeco/contracts/language-protocol';
import { createPool, PgFairScheduler, postgresEngine } from '@keeco/storage';
import { isEntityId, newEntityId } from '@keeco/ids';
import { SqlBudgetReservations } from '@keeco/quota';
import { buildApp } from '../apps/api/src/app.js';
import { createModelProviderFetch } from '@keeco/model-gateway';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('native gateway in the actual API assembly (isolated DB/files/cookie)', () => {
  it('supports personal registration, native image requests and dedicated embeddings with real authorization and metering', async () => {
    const loaded = await loadConfig('.local/test-database.yaml');
    if (!loaded.database) throw Error('Test database required');
    const schema = `gateway_media_${randomBytes(8).toString('hex')}`;
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-gateway-media-'));
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    const received: Record<string, unknown>[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        received.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            req.url?.endsWith('/embeddings')
              ? {
                  model: 'embedding-upstream',
                  data: [{ index: 0, embedding: [1, 2] }],
                  usage: { prompt_tokens: 2, total_tokens: 2 }
                }
              : {
                  id: 'external-response-id',
                  object: 'response',
                  output: [
                    {
                      type: 'message',
                      role: 'assistant',
                      content: [{ type: 'output_text', text: 'Image received' }]
                    }
                  ],
                  usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 }
                }
          )
        );
      });
    });
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw Error('Socket required');
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory },
          identity: { cookieName: `keeco_${schema}` },
          logging: { level: 'silent' },
          secrets: { masterKey: randomBytes(32).toString('base64') }
        }),
        { modelProviderFetch: createModelProviderFetch({ allowPrivate: true }) }
      );
      const registered = await api.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'multimodal@example.test', password: 'Multimodal-isolated-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const cookieHeader = registered.headers['set-cookie'];
      const cookie = (Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader)!.split(';')[0]!;
      const headers = { cookie };
      expect(cookie.startsWith(`keeco_${schema}=`)).toBe(true);
      const provider = await api.app.inject({
        method: 'POST',
        url: '/api/v1/model-providers?scope=own',
        headers,
        payload: {
          providerKey: 'fixture',
          name: 'Fixture',
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          apiKey: 'test-only-secret'
        }
      });
      expect(provider.statusCode, provider.body).toBe(201);
      const modelScope: string[] = [];
      for (const [name, protocol] of [
        ['vision', 'openai.responses'],
        ['embedding', 'openai.embeddings']
      ]) {
        const created = await api.app.inject({
          method: 'POST',
          url: '/api/v1/models?scope=own',
          headers,
          payload: {
            providerId: provider.json().data.id,
            modelId: name,
            upstreamModelId: `${name}-upstream`,
            name: name,
            protocol
          }
        });
        expect(created.statusCode, created.body).toBe(201);
        modelScope.push(created.json().data.id);
      }
      const key = await api.app.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/api-keys',
        headers,
        payload: { name: 'isolated-key', modelScope: modelScope, expiresAt: null }
      });
      expect(key.statusCode, key.body).toBe(201);
      const copied = await api.app.inject({
        method: 'POST',
        headers,
        url: '/api/self/v1/gateway/api-keys/copy?id=' + key.json().id
      });
      expect(copied.statusCode).toBe(200);
      // Historical active model slots must no longer block the real API assembly.
      const providerSubject = (
        await pool.query('SELECT id,tenant_id,owner_user_id FROM model_providers')
      ).rows[0];
      const scheduler = new PgFairScheduler(pool);
      const oldSlots: string[] = [];
      for (let i = 0; i < 4; i++) {
        for (const resource of [
          'model-dispatch',
          `provider:${providerSubject.tenant_id}:${providerSubject.id}`
        ]) {
          const id = newEntityId();
          expect(
            await scheduler.enqueue({
              id,
              resource,
              actor: providerSubject.owner_user_id,
              limit: 4,
              actorLimit: 4
            })
          ).toBe(true);
          expect(await scheduler.claim(id)).toBe(true);
          oldSlots.push(id);
        }
      }
      const input = [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Describe' },
            {
              type: 'input_image',
              image_url: `data:image/png;base64,${Buffer.alloc(80_000, 1).toString('base64')}`
            }
          ]
        }
      ];
      const response = await api.app.inject({
        method: 'POST',
        url: '/api/llm/v1/responses',
        headers: { authorization: `Bearer ${copied.json().token}` },
        payload: { model: 'fixture/vision-upstream', input }
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(received[0]).toEqual({
        model: 'vision-upstream',
        input,
        max_output_tokens: DEFAULT_MAX_TOKENS
      });
      const embedded = await api.app.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/embeddings',
        headers,
        payload: { model: 'embedding', input: 'hello', dimensions: 2 }
      });
      expect(embedded.statusCode, embedded.body).toBe(200);
      expect(embedded.json().data).toEqual([{ index: 0, embedding: [1, 2] }]);
      const wrongOperation = await api.app.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/chat/completions',
        headers,
        payload: { model: 'embedding', messages: [{ role: 'user', content: 'wrong route' }] }
      });
      expect(wrongOperation.statusCode, wrongOperation.body).toBe(400);
      expect(wrongOperation.json().error.code).toBe('model_protocol_mismatch');
      expect(received).toHaveLength(2);
      expect(
        (await pool.query('SELECT id FROM resource_dispatch_queue ORDER BY id')).rows.map(
          (row) => row.id
        )
      ).toEqual([...oldSlots].sort());
      const available = await api.app.inject({
        url: '/api/self/v1/models?view=execution',
        headers
      });
      expect(JSON.stringify(available.json())).not.toContain('embedding-upstream');
      const form = new FormData();
      form.append(
        'file',
        new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' }),
        'source.png'
      );
      const formRequest = new Request('http://fixture.invalid', { method: 'POST', body: form });
      const uploaded = await api.app.inject({
        method: 'POST',
        url: '/api/self/v1/agent-attachments',
        headers: { ...headers, 'content-type': formRequest.headers.get('content-type')! },
        payload: Buffer.from(await formRequest.arrayBuffer())
      });
      expect(uploaded.statusCode, uploaded.body).toBe(201);
      expect(isEntityId(uploaded.json().id)).toBe(true);
      expect(uploaded.json()).toMatchObject({
        nativeInputReady: true,
        status: 'ready',
        textExtractionStatus: 'not_required'
      });
      const trace = await pool.query(
        "SELECT request_snapshot->>'protocol' AS protocol, status, operation, prompt_tokens, completion_tokens FROM request_traces"
      );
      expect(trace.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ protocol: 'openai.responses', status: 'succeeded' }),
          expect.objectContaining({
            protocol: 'openai.embeddings',
            status: 'succeeded',
            operation: 'embeddings',
            prompt_tokens: 2,
            completion_tokens: 0
          })
        ])
      );
      const subject = (await pool.query('SELECT id,tenant_id FROM identity_users')).rows[0];
      // The billing assertions below exercise a platform-funded provider;
      // personal providers deliberately bypass the platform monthly ledger.
      await pool.query('UPDATE model_providers SET owner_user_id=NULL');
      await pool.query('UPDATE models SET owner_user_id=NULL');
      await pool.query(
        `INSERT INTO tenant_quotas(tenant_id,monthly_token_limit,monthly_cost_limit,member_monthly_token_limit,member_monthly_cost_limit)
        VALUES ($1,1000,1,1000,1)`,
        [subject.tenant_id]
      );
      await pool.query(`UPDATE models SET pricing=$1 WHERE model_id='embedding'`, [
        JSON.stringify({
          currency: 'CNY',
          inputPer1k: '1',
          outputPer1k: '0',
          timeOfDayPricing: {
            version: 1,
            timeZone: 'Asia/Shanghai',
            bands: [{ start: '00:00', end: '24:00', prices: { inputPer1k: '10' } }]
          }
        })
      ]);
      const billable = await api.app.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/embeddings',
        headers,
        payload: { model: 'embedding', input: 'charge', dimensions: 2 }
      });
      expect(billable.statusCode, billable.body).toBe(200);
      expect(received).toHaveLength(3);
      const pinnedPrice = (
        await pool.query('SELECT pricing_snapshot FROM monthly_quota_reservations')
      ).rows[0].pricing_snapshot;
      expect(pinnedPrice.inputPer1k).toBe('10');
      expect(pinnedPrice.timeOfDayPricing).toBeUndefined();
      expect(pinnedPrice.pricingTimeZone).toBe('Asia/Shanghai');
      const quota = await api.app.inject({ url: '/api/self/v1/quota?period=billing', headers });
      expect(quota.statusCode, quota.body).toBe(200);
      expect(quota.json()).toMatchObject({
        subjectId: (await api.app.inject({ url: '/api/v1/account/profile', headers })).json()
          .accountId,
        usedTokens: 2,
        usedCostCents: 2,
        usedCost: '0.020000000000'
      });
      const statistics = await api.app.inject({
        url: '/api/self/v1/usage/statistics?period=billing&sections=totals,trend_basic,by_model',
        headers
      });
      expect(statistics.statusCode, statistics.body).toBe(200);
      expect(statistics.json().totals.costCents).toBe(2);
      expect(statistics.json().billingPeriod.cycleDay).toBe(1);
      await pool.query(
        "INSERT INTO billing_currency_rates VALUES ('USD','CNY','2000-01-01',7.1,'isolated')"
      );
      await pool.query(
        `INSERT INTO usage_events(id,tenant_id,subject_user_id,request_id,model_id,protocol,status,cost_decimal,cost_micros,currency)
        VALUES ($1,$2,$3,'historical-usd','historical-model','legacy','succeeded',1,1000000,'USD')`,
        [newEntityId(), subject.tenant_id, subject.id]
      );
      const converted = await api.app.inject({
        url: '/api/self/v1/usage/statistics?period=billing',
        headers
      });
      expect(converted.statusCode, converted.body).toBe(200);
      expect(converted.json().totals.costCents).toBe(712);
      expect(converted.json().totals.costByCurrency).toEqual(
        expect.arrayContaining([
          { currency: 'CNY', cost: 0.02, costCents: 2, costDecimal: '0.020000000000' },
          { currency: 'USD', cost: 1, costCents: 100, costDecimal: '1.000000000000' }
        ])
      );
      expect(
        (await pool.query('SELECT state,actual_tokens,actual_cost FROM monthly_quota_reservations'))
          .rows
      ).toEqual([{ state: 'settled', actual_tokens: '2', actual_cost: '0.020000000000' }]);
      await pool.query("UPDATE monthly_quotas SET token_limit=1 WHERE subject_type='account'");
      const refused = await api.app.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/embeddings',
        headers,
        payload: { model: 'embedding', input: 'refuse', dimensions: 2 }
      });
      expect(refused.statusCode, refused.body).toBe(402);
      expect(refused.json().error).toMatchObject({
        code: 'monthly_quota_exceeded',
        type: 'insufficient_quota',
        retryable: false
      });
      expect(received).toHaveLength(3);
      expect(
        (await pool.query('SELECT used_tokens,reserved_tokens FROM monthly_quotas')).rows
      ).toEqual([
        { used_tokens: '2', reserved_tokens: '0' },
        { used_tokens: '2', reserved_tokens: '0' }
      ]);
      await pool.query('UPDATE monthly_quotas SET token_limit=10000,cost_limit=1000');
      await pool.query('UPDATE model_providers SET tpm_limit=60');
      await pool.query(
        "UPDATE models SET context_length=40,max_output_tokens=20,pricing=$1 WHERE model_id='vision'",
        [JSON.stringify({ currency: 'CNY', inputPer1k: '1', outputPer1k: '1' })]
      );
      const providerRow = (await pool.query('SELECT id,tenant_id FROM model_providers')).rows[0];
      const budgets = new SqlBudgetReservations(postgresEngine(pool, { detached: true })),
        hold = newEntityId();
      await budgets.reserve({
        id: hold,
        tenantId: providerRow.tenant_id,
        bucket: `provider:${providerRow.id}:tokens`,
        amount: 60,
        limit: 60,
        windowMs: 60000
      });
      const boundedRequest = {
        method: 'POST' as const,
        url: '/api/self/v1/gateway/responses',
        headers,
        payload: { model: 'vision', input: 'bounded' }
      };
      const noSlot = await api.app.inject(boundedRequest);
      expect(noSlot.statusCode, noSlot.body).toBe(429);
      expect(received).toHaveLength(3);
      await budgets.settle(hold, 0);
      const admitted = await api.app.inject(boundedRequest);
      expect(admitted.statusCode, admitted.body).toBe(200);
      expect(received).toHaveLength(4);
      expect(received[3]?.max_output_tokens).toBe(20);
      expect(
        (
          await pool.query('SELECT actual,settled FROM resource_budget_reservations WHERE id<>$1', [
            hold
          ])
        ).rows
      ).toEqual([{ actual: '6', settled: true }]);
    } finally {
      try {
        await api?.app.close();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
          rmSync(directory, { recursive: true, force: true });
        }
      }
    }
  }, 30_000);
});
