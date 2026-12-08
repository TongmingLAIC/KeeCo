import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { newSessionToken } from '@keeco/identity';
import { MemoryBudgetReservations, QuotaGuard, InMemoryRateWindow } from '@keeco/quota';
import { modelSemanticDigest } from '@keeco/agent-runtime';
import { SecretsBox } from '@keeco/secrets';
import {
  createModelProviderFetch,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { LocalConnectedModels } from '../apps/api/src/local-connected-models.js';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { postgresEngine } from '@keeco/storage';

it.each([
  [false, 'model', false, false],
  [true, 'model', false, false],
  [true, 'conversation', false, false],
  [true, 'conversation', true, false],
  [true, 'conversation', false, true],
  [true, 'conversation', true, true]
] as const)(
  'charges only the enterprise and refuses revoked authority (managed quota: %s)',
  async (managed, action, streaming = false, bounded = false) => {
    const world = await cloudCredentialWorld({
      modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
    });
    let calls = 0;
    let providerInput:
      | {
          stream?: boolean;
          max_tokens?: number;
          messages?: { role: string; content: string; reasoning_content?: string }[];
        }
      | undefined;
    const provider = createServer((request, response) => {
      let input = '';
      request.on('data', (chunk) => {
        input += chunk;
      });
      request.on('end', () => {
        calls++;
        providerInput = JSON.parse(input);
        if (streaming) {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const chunk of [
            { choices: [{ index: 0, delta: { content: 'isolated result' }, finish_reason: null }] },
            {
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
            }
          ])
            response.write(`data: ${JSON.stringify(chunk)}\n\n`);
          response.end('data: [DONE]\n\n');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'isolated result' },
                finish_reason: 'stop'
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          })
        );
      });
    });
    try {
      await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
      const address = provider.address();
      if (!address || typeof address === 'string') throw Error('provider address required');
      const registered = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'device-resources@example.test',
          password: 'Resource-isolated-password-123'
        }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const accountId = registered.json().accountId;
      const cookie = world.cookieOf(registered);
      const tenantId = newEntityId(),
        memberId = newEntityId();
      await world.pool.query(
        "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Enterprise resource test','organization','active')",
        [tenantId]
      );
      await world.pool.query(
        "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'member@example.test','Member','active','[\"member\"]','!',now(),now())",
        [memberId, tenantId]
      );
      await world.pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [memberId, accountId, tenantId]
      );
      await world.pool.query(
        "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='member'",
        [memberId]
      );
      // Provision the isolated enterprise catalog in its original encryption scope.
      const store = new SqlModelCatalogStore(postgresEngine(world.pool, { detached: true }), {
        preferences: { owner: 'account' }
      });
      const credentials = new ProviderCredentialResolver(
        new SecretsBox({ masterKey: world.config.secrets!.masterKey! })
      );
      const provisioning = new ModelCatalogService(
        store,
        credentials,
        new ProviderProbe({ store, credentials }),
        new TenantScopeModelAccessPolicy(store)
      );
      const administrator = {
        tenantId,
        userId: newEntityId(),
        admin: true,
        managementScope: 'platform' as const
      };
      const endpoint = await provisioning.createProvider(administrator, {
        providerKey: 'isolated',
        name: 'Isolated provider',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'isolated-no-real-key'
      });
      const { id: modelId } = await provisioning.createModel(administrator, {
        providerId: endpoint.id,
        modelId: 'isolated-model',
        upstreamModelId: 'isolated-upstream',
        name: 'Enterprise model',
        protocol: 'openai.chat',
        ...(bounded ? { contextLength: 100000, maxOutputTokens: 64 } : {}),
        pricing: { currency: 'CNY', inputPer1k: '0.01', outputPer1k: '0.02' }
      });
      // Enterprise membership alone is not a model grant.
      await world.pool.query(
        "INSERT INTO model_grants(id,tenant_id,model_catalog_id,scope,subject_id,status,created_at) VALUES($1,$2,$3,'user',$4,'active',now())",
        [newEntityId(), tenantId, modelId, memberId]
      );
      const personalTenant = (
        await world.pool.query(
          'SELECT tenant_id FROM identity_account_memberships WHERE account_id=$1 AND tenant_id<>$2 LIMIT 1',
          [accountId, tenantId]
        )
      ).rows[0].tenant_id;
      await world.pool.query(
        'INSERT INTO tenant_quotas(tenant_id,monthly_cost_limit,member_monthly_cost_limit) VALUES($1,100,10)',
        [personalTenant]
      );
      if (managed)
        await world.pool.query(
          'INSERT INTO tenant_quotas(tenant_id,monthly_cost_limit,member_monthly_cost_limit) VALUES($1,100,10)',
          [tenantId]
        );
      const personalBefore = (
        await world.pool.query('SELECT to_jsonb(q) value FROM tenant_quotas q WHERE tenant_id=$1', [
          personalTenant
        ])
      ).rows;
      const oldUsageId = newEntityId();
      await world.pool.query(
        "INSERT INTO usage_events(id,tenant_id,request_id,subject_user_id,model_id,protocol,status,total_tokens,cost_micros,currency) VALUES($1,$2,'historical',$3,'historical','openai','succeeded',99,123,'CNY')",
        [oldUsageId, tenantId, memberId]
      );
      const historical = (
        await world.pool.query('SELECT to_jsonb(u) value FROM usage_events u WHERE id=$1', [
          oldUsageId
        ])
      ).rows[0];
      const issued = await world.app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access',
        headers: { cookie, host: 'localhost', origin: 'http://localhost' }
      });
      expect(issued.statusCode, issued.body).toBe(200);
      const code = JSON.parse(
        Buffer.from(
          issued.json().authorizationCode.slice('keeco-connect:'.length),
          'base64url'
        ).toString()
      ).code;
      const deviceKey = newSessionToken();
      const consumed = await world.app.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/pairing/consume',
        payload: { code, deviceKey, metadata: { ip: null, userAgent: 'Isolated resource device' } }
      });
      expect(consumed.statusCode, consumed.body).toBe(200);
      const deviceHeaders = {
        authorization: `Bearer ${deviceKey}`,
        ...(streaming ? { accept: 'application/x-ndjson' } : {})
      };
      const catalog = await world.app.inject({
        method: 'POST',
        url: '/api/v1/device-resources/catalog',
        headers: deviceHeaders,
        payload: {}
      });
      expect(catalog.statusCode, catalog.body).toBe(200);
      expect(catalog.json().models).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: modelId,
            reasoningReplayProtocol: 'assistant-reasoning-v1',
            source: expect.objectContaining({ id: tenantId })
          })
        ])
      );
      const payload = {
        tenantId,
        resourceId: modelId,
        ...(action === 'model'
          ? { messages: [{ role: 'user', text: 'Only isolated test input' }] }
          : {
              transcript: [
                { role: 'user', content: 'My chosen word is blue.' },
                { role: 'assistant', content: 'Noted.', reasoning: 'Exact reasoning\n  😀' },
                { role: 'user', content: 'Repeat my word.' }
              ],
              tools: [],
              instructions: ['A'.repeat(72_000)],
              ...(bounded
                ? {
                    inferenceBudget: {
                      protocol: 'single-inference-v1',
                      maxInputTokens: 100000,
                      maxOutputTokens: 64,
                      inputAccounting: 'capacity-reservation'
                    }
                  }
                : {})
            })
      };
      const used = await world.app.inject({
        method: 'POST',
        url: `/api/v1/device-resources/${action}`,
        headers: deviceHeaders,
        payload
      });
      expect(used.statusCode, used.body).toBe(200);
      const frames = streaming
        ? used.body
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [];
      if (streaming)
        expect(frames).toContainEqual({ type: 'delta', delta: { text: 'isolated result' } });
      const result = streaming ? frames.at(-1).data : used.json();
      expect(action === 'model' ? result.text : result.response.content).toBe('isolated result');
      if (action === 'conversation')
        expect(
          providerInput?.messages?.find((message) => message.role === 'assistant')
        ).toMatchObject({ content: 'Noted.', reasoning_content: 'Exact reasoning\n  😀' });
      expect(result.receipts).toEqual([
        expect.objectContaining({
          fundingKind: 'enterprise',
          fundingOwnerId: tenantId,
          billingMode: 'platform',
          totalTokens: 15
        })
      ]);
      const summary = await world.app.inject({
        method: 'POST',
        url: '/api/v1/device-resources/summary',
        headers: deviceHeaders,
        payload: {}
      });
      expect(summary.statusCode, summary.body).toBe(200);
      expect(summary.json().enterprises).toEqual([
        expect.objectContaining({
          tenantId,
          status: managed ? 'available' : 'not_configured',
          usage: [expect.objectContaining({ tokens: '15', calls: '1', currency: 'CNY' })]
        })
      ]);
      if (managed)
        expect(summary.json().enterprises[0].quota).toMatchObject({
          usedTokens: 15,
          subjectId: accountId
        });
      expect(calls).toBe(1);
      expect(Boolean(providerInput?.stream)).toBe(streaming);
      if (bounded) expect(providerInput?.max_tokens).toBe(64);
      expect(
        (
          await world.pool.query(
            'SELECT to_jsonb(q) value FROM tenant_quotas q WHERE tenant_id=$1',
            [personalTenant]
          )
        ).rows
      ).toEqual(personalBefore);
      expect(
        (
          await world.pool.query(
            'SELECT count(*)::int count FROM monthly_quotas WHERE tenant_id=$1',
            [personalTenant]
          )
        ).rows[0].count
      ).toBe(0);
      if (managed) {
        const quota = (
          await world.pool.query(
            "SELECT used_tokens::text,used_cost::text FROM monthly_quotas WHERE tenant_id=$1 AND subject_type='account' AND subject_id=$2",
            [tenantId, accountId]
          )
        ).rows[0];
        expect(quota).toEqual({ used_tokens: '15', used_cost: '0.000200000000' });
      }
      if (bounded) {
        const malformed = await world.app.inject({
          method: 'POST',
          url: '/api/v1/device-resources/conversation',
          headers: deviceHeaders,
          payload: {
            ...payload,
            inferenceBudget: {
              protocol: 'single-inference-v1',
              maxInputTokens: 100000,
              maxOutputTokens: 0,
              inputAccounting: 'capacity-reservation'
            }
          }
        });
        expect(malformed.statusCode).toBe(400);
        expect(calls).toBe(1);
      }
      let goalCalls = 0;
      if (bounded && !streaming) {
        const localActor = {
          tenantId: newEntityId(),
          userId: newEntityId(),
          ownerId: newEntityId()
        };
        const connection = {
          id: newEntityId(),
          ownerId: localActor.ownerId,
          accountId,
          deviceId: consumed.json().deviceId as string,
          baseUrl: 'https://isolated.example',
          targetScope: 'isolated',
          state: 'connected' as const
        };
        const connected = new LocalConnectedModels({
          actor: async () => localActor,
          links: { list: async () => [connection], finish: async () => {} },
          credentials: {
            outboundCredentialOf: async () => ({
              kind: 'ok',
              deviceKey,
              generation: 1,
              baseUrl: connection.baseUrl,
              targetScope: connection.targetScope,
              targetTenantId: tenantId,
              expiresAt: null,
              learnedAt: 0,
              updatedAt: 0
            })
          },
          fetchImpl: async (url, options) => {
            const response = await world.app.inject({
              method: 'POST',
              url: new URL(String(url)).pathname,
              headers: options?.headers as Record<string, string>,
              payload: JSON.parse(String(options?.body))
            });
            return new Response(response.body, {
              status: response.statusCode,
              headers: { 'content-type': String(response.headers['content-type']) }
            });
          }
        });
        const identifier = (await connected.list(localActor)).find(
          (item) => item.resource.id === modelId
        )!.identifier;
        const authority = connected.authority(
          {
            defaultIdentifier: async () => null,
            resolveAuthorized: async () => {
              throw Error('local fallback forbidden');
            }
          },
          new InMemoryModelCatalogStore()
        );
        const semantics = await authority.resolveAuthorized(localActor, identifier);
        const reservations = new MemoryBudgetReservations();
        const goalId = newEntityId();
        const client = connected.client(
          {
            id: 'unused-local',
            generate: async () => {
              throw Error('local fallback forbidden');
            }
          },
          {
            quotaGuard: new QuotaGuard({ reservations, forTenant: () => new InMemoryRateWindow() }),
            usageMeter: null,
            traceSink: null,
            goalBudget: async () => ({ tenantId: localActor.tenantId, goalId, maxTokens: 100079 })
          }
        );
        const localRequest = {
          transcript: [{ role: 'user' as const, content: 'Read the project' }],
          tools: [],
          stream: false,
          invocation: {
            runId: newEntityId(),
            callId: newEntityId(),
            attemptId: newEntityId(),
            generation: 1,
            bindingDigest: null,
            principal: {
              tenantId: localActor.tenantId,
              workspaceId: newEntityId(),
              subjectId: localActor.userId,
              subjectKind: 'user' as const,
              source: 'automation' as const
            },
            modelIdentifier: identifier,
            modelCatalogId: null,
            modelSemanticDigest: modelSemanticDigest({ identifier, ...semantics }),
            agentReleaseId: null,
            tool: null
          }
        };
        expect((await client.generate(localRequest)).usage?.totalTokens).toBe(15);
        expect((await client.generate(localRequest)).usage?.totalTokens).toBe(15);
        await expect(client.generate(localRequest)).rejects.toMatchObject({
          code: 'goal_token_budget_exhausted'
        });
        goalCalls = 2;
        expect(calls).toBe(3);
        expect(providerInput?.max_tokens).toBe(64);
        expect(await reservations.pending()).toEqual([]);
      }
      await world.pool.query(
        "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE account_id=$1 AND user_id=$2",
        [accountId, memberId]
      );
      const denied = await world.app.inject({
        method: 'POST',
        url: `/api/v1/device-resources/${action}`,
        headers: deviceHeaders,
        payload
      });
      expect(denied.statusCode, denied.body).toBe(403);
      await world.app.inject({
        method: 'POST',
        url: `/api/v1/account/device-access/${consumed.json().deviceId}/revoke`,
        headers: { cookie, host: 'localhost', origin: 'http://localhost' }
      });
      const revoked = await world.app.inject({
        method: 'POST',
        url: `/api/v1/device-resources/${action}`,
        headers: deviceHeaders,
        payload
      });
      expect(revoked.statusCode, revoked.body).toBe(401);
      expect(
        (
          await world.app.inject({
            method: 'POST',
            url: '/api/v1/device-resources/summary',
            headers: deviceHeaders,
            payload: {}
          })
        ).statusCode
      ).toBe(401);
      expect(calls).toBe(1 + goalCalls);
      expect(
        (
          await world.pool.query('SELECT to_jsonb(u) value FROM usage_events u WHERE id=$1', [
            oldUsageId
          ])
        ).rows[0]
      ).toEqual(historical);
      expect(
        (await world.pool.query('SELECT count(*)::int count FROM usage_events')).rows[0].count
      ).toBe(2 + goalCalls);
    } finally {
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
      await world.close();
    }
  },
  60_000
);
