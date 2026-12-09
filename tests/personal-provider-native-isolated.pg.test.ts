import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { createModelProviderFetch } from '@keeco/model-gateway';
import { buildApp } from '../apps/api/src/app.js';

const databaseConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const run = existsSync(databaseConfig) ? describe : describe.skip;
run('personal provider in isolated full API assembly', () => {
  it('calls without model rows, streams/counts, records usage, rejects foreign callers/scopes/revocation and enforces limits', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw Error('Independent TEST database required');
    const daily = existsSync('config/local.yaml') ? await loadConfig('config/local.yaml') : null;
    if (daily?.database) {
      // A different schema in the daily database is not an isolated test database.
      const endpoint = (connection: string) => {
        const url = new URL(connection);
        const host = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
          ? 'loopback'
          : url.hostname;
        return `${host}:${url.port || '5432'}${url.pathname}`;
      };
      expect(endpoint(loaded.database.connectionString)).not.toBe(
        endpoint(daily.database.connectionString)
      );
    }
    const schema = `personal_native_${randomBytes(8).toString('hex')}`;
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-personal-native-'));
    const cookieName = `test_${schema}`;
    // The full cloud composition requires a bounded PostgreSQL transaction horizon.
    // Set it only on this test's connections, never on the shared database/role.
    const testConnection = new URL(loaded.database.connectionString);
    testConnection.searchParams.set(
      'options',
      `-c search_path=${schema} -c transaction_timeout=30s`
    );
    const database = { ...loaded.database, schema, connectionString: testConnection.toString() };
    const pool = createPool(database, () => {});
    const received: { path: string; model: string; auth: string | undefined }[] = [];
    const stream =
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"synthetic"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        received.push({
          path: req.url!,
          model: body.model,
          auth: req.headers['x-api-key'] as string
        });
        if (body.model === 'missing') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { type: 'not_found_error', message: 'Synthetic upstream model missing' }
            })
          );
        } else if (req.url?.endsWith('/count_tokens')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ input_tokens: 5 }));
        } else if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(stream);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'external-message',
              type: 'message',
              role: 'assistant',
              model: body.model,
              content: [{ type: 'text', text: 'synthetic' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 5, output_tokens: 3 }
            })
          );
        }
      });
    });
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
      const addr = upstream.address();
      if (!addr || typeof addr === 'string') throw Error('Socket required');
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory },
          identity: { cookieName },
          logging: { level: 'silent' },
          secrets: { masterKey: randomBytes(32).toString('base64') }
        }),
        { modelProviderFetch: createModelProviderFetch({ allowPrivate: true }) }
      );
      const app = api.app;
      const register = async (email: string) => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Personal-isolated-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const value = response.headers['set-cookie'];
        const cookie = (Array.isArray(value) ? value[0] : value)!.split(';')[0]!;
        expect(cookie.startsWith(`${cookieName}=`)).toBe(true);
        return { cookie };
      };
      const owner = await register('personal-owner@example.test');
      const stranger = await register('personal-stranger@example.test');
      const providerResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/model-providers?scope=own',
        headers: owner,
        payload: {
          providerKey: 'zai',
          name: 'Synthetic ZAI',
          baseUrl: `http://127.0.0.1:${addr.port}/api/anthropic`,
          apiKey: 'synthetic-upstream-secret'
        }
      });
      expect(providerResponse.statusCode, providerResponse.body).toBe(201);
      const provider = providerResponse.json().data;
      const keyResponse = await app.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/api-keys',
        headers: owner,
        payload: { name: 'isolated-native' }
      });
      expect(keyResponse.statusCode, keyResponse.body).toBe(201);
      const key = keyResponse.json();
      // Reproduce production: tenant billing is configured, but this provider is personal.
      await pool.query(
        `INSERT INTO tenant_quotas(tenant_id,monthly_token_limit,monthly_cost_limit,member_monthly_token_limit,member_monthly_cost_limit) SELECT tenant_id,1,0.000001,1,0.000001 FROM model_providers WHERE id=$1 ON CONFLICT (tenant_id) DO NOTHING`,
        [provider.id]
      );
      const call = (model = 'zai/glm-5.3', extra: Record<string, unknown> = {}, count = false) =>
        app.inject({
          method: 'POST',
          url: `/api/gateway/anthropic/v1/messages${count ? '/count_tokens' : ''}`,
          headers: { 'x-api-key': key.token },
          payload: {
            model,
            max_tokens: 16,
            messages: [{ role: 'user', content: 'synthetic' }],
            ...extra
          }
        });
      const update = async (patch: Record<string, unknown>) => {
        const response = await app.inject({
          method: 'POST',
          url: `/api/v1/model-providers/update?scope=own&id=${provider.id}`,
          headers: owner,
          payload: { id: provider.id, ...patch }
        });
        expect(response.statusCode, response.body).toBe(200);
      };
      const first = await call();
      expect(first.statusCode, first.body).toBe(200);
      expect(received[0]).toEqual({
        path: '/api/anthropic/v1/messages',
        model: 'glm-5.3',
        auth: 'synthetic-upstream-secret'
      });
      const streamed = await call('zai/vendor/glm-5.3', { stream: true });
      expect(streamed.statusCode, streamed.body).toBe(200);
      expect(streamed.body).toBe(stream);
      expect(received[1]?.model).toBe('vendor/glm-5.3');
      expect((await call(undefined, {}, true)).json()).toEqual({ input_tokens: 5 });
      expect(received[2]?.path).toBe('/api/anthropic/v1/messages/count_tokens');
      const missing = await call('zai/missing');
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBe('provider_http_error');
      expect((await pool.query('SELECT count(*)::int n FROM models')).rows[0].n).toBe(0);
      const events = (
        await pool.query(
          'SELECT model_catalog_id,route_id,provider_id,model_id,cost_micros,total_tokens FROM usage_events'
        )
      ).rows;
      expect(events).toHaveLength(3); // count_tokens has no usage ledger charge.
      expect(events.filter((row) => row.total_tokens === 8)).toHaveLength(2);
      expect(
        events.every(
          (row) =>
            row.model_catalog_id === null &&
            row.route_id === null &&
            row.provider_id === provider.id &&
            row.cost_micros === null
        )
      ).toBe(true);
      const traces = (
        await pool.query('SELECT model_catalog_id,provider_id,status FROM request_traces')
      ).rows;
      expect(traces).toHaveLength(4);
      expect(
        traces.every((row) => row.model_catalog_id === null && row.provider_id === provider.id)
      ).toBe(true);
      const foreign = await app.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/anthropic/messages',
        headers: stranger,
        payload: { model: 'zai/glm-5.3', max_tokens: 16, messages: [] }
      });
      expect(foreign.statusCode).toBe(404);
      for (const scopes of [{ models: ['other/model'] }, { endpoints: ['responses'] }]) {
        await pool.query('UPDATE gateway_api_keys SET scopes=$1 WHERE id=$2', [
          JSON.stringify(scopes),
          key.id
        ]);
        expect((await call()).statusCode).toBe(403);
      }
      await pool.query("UPDATE gateway_api_keys SET scopes='{}' WHERE id=$1", [key.id]);
      await update({ status: 'disabled' });
      expect((await call()).statusCode).toBe(503);
      await update({ status: 'active', rpmLimit: 1 });
      expect((await call()).statusCode).toBe(200);
      const limited = await call('zai/another-model');
      expect(limited.statusCode, limited.body).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
      await update({ rpmLimit: null, tpmLimit: 100 });
      expect((await call()).json().error.code).toBe('provider_budget_operation_unverifiable');
      await update({ tpmLimit: null, spendLimitMicros: 100 });
      expect((await call()).statusCode).toBe(503);
      await update({ spendLimitMicros: null });
      const revoke = await app.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/api-keys/delete',
        headers: owner,
        payload: { id: key.id }
      });
      expect(revoke.statusCode, revoke.body).toBe(200);
      expect((await call()).statusCode).toBe(401);
      expect(received).toHaveLength(5);
    } finally {
      try {
        await api?.app.close();
      } finally {
        upstream.closeAllConnections();
        await new Promise<void>((done) => upstream.close(() => done()));
        try {
          await dropTestSchema(pool, schema);
          expect(
            (await pool.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount
          ).toBe(0);
        } finally {
          await pool.end();
          rmSync(directory, { recursive: true, force: true });
          expect(existsSync(directory)).toBe(false);
        }
      }
    }
  }, 90_000);
});
