import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../apps/api/src/app.js';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
const configPath = process.env.KEECO_TEST_DATABASE_CONFIG;
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
describe.skipIf(!configPath)('video and multimodal embedding in native API assembly', () => {
  it('uses existing registration, key scopes, native routes, management and restart recovery', async () => {
    const loaded = await loadConfig(configPath!);
    const pool = await openMigratedTestPool(loaded.database!, cleanups);
    const schema = (await pool.query('SELECT current_schema() AS schema')).rows[0].schema as string;
    const directory = await mkdtemp(join(tmpdir(), 'keeco-video-api-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const connection = new URL(loaded.database!.connectionString);
    connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
    const config = configSchema.parse({
      database: { ...loaded.database, schema, connectionString: connection.toString() },
      artifacts: { directory },
      identity: { cookieName: 'keeco_video_isolated' },
      logging: { level: 'silent' },
      secrets: { masterKey: randomBytes(32).toString('base64') }
    });
    const sends: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      sends.push(`${init?.method ?? 'GET'} ${path}`);
      if (path.endsWith('/content'))
        return new Response('durable-video', { headers: { 'content-type': 'video/mp4' } });
      if (path.endsWith('/embeddings'))
        return Response.json({
          data: [{ index: 0, embedding: [1, 2] }],
          usage: { prompt_tokens: 3, total_tokens: 3 }
        });
      return Response.json({
        id: 'task_123',
        status: init?.method === 'POST' ? 'queued' : 'completed',
        usage: { video_seconds: 4 }
      });
    };
    let api = await buildApp(config, { modelProviderFetch: fetchImpl });
    cleanups.push(() => api.app.close());
    const registered = await api.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'video@example.test', password: 'Video-contract-isolated-123' }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const cookie = String(registered.headers['set-cookie']).split(';')[0]!;
    const headers = { cookie };
    const post = async (url: string, payload: object) => {
      const res = await api.app.inject({ method: 'POST', url, headers, payload });
      expect(res.statusCode, res.body).toBeLessThan(300);
      return res.json();
    };
    const provider = await post('/api/v1/model-providers?scope=own', {
      providerKey: 'video',
      name: 'Fixture',
      baseUrl: 'https://provider.example.test/v1',
      apiKey: 'fixture-only'
    });
    const video = await post('/api/v1/models?scope=own', {
      providerId: provider.data.id,
      modelId: 'video-model',
      name: 'Video',
      protocol: 'omniroute.video-job',
      upstreamModelId: 'upstream-video'
    });
    const embedding = await post('/api/v1/models?scope=own', {
      providerId: provider.data.id,
      modelId: 'mm-embedding',
      name: 'Embedding',
      protocol: 'jina.embeddings',
      upstreamModelId: 'embedding',
      contextLength: 8192
    });
    const key = await post('/api/self/v1/gateway/api-keys', {
      name: 'video-key',
      modelScope: [video.data.id],
      expiresAt: null
    });
    const { token } = await post('/api/self/v1/gateway/api-keys/copy?id=' + key.id, {});
    expect(typeof token).toBe('string');
    const denied = await api.app.inject({
      method: 'POST',
      url: '/api/llm/v1/multimodal-embeddings',
      headers: { authorization: `Bearer ${token}` },
      payload: { model: 'video/embedding', input: [{ type: 'text', text: 'query' }] }
    });
    expect(denied.statusCode).toBe(403);
    const embedded = await api.app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/multimodal-embeddings',
      headers,
      payload: {
        model: embedding.data.id,
        input: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }
        ],
        dimensions: 2
      }
    });
    expect(embedded.statusCode, embedded.body).toBe(200);
    expect(embedded.json().data).toHaveLength(1);
    // Apply a key restriction before enqueue. The worker must use the original peer when it revalidates.
    await pool.query('UPDATE gateway_api_keys SET scopes = scopes || $2::jsonb WHERE id = $1', [
      key.id,
      JSON.stringify({ ipAllowlist: ['127.0.0.1'] })
    ]);
    const created = await api.app.inject({
      method: 'POST',
      url: '/api/llm/v1/videos',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'api-restart' },
      payload: { model: 'video/upstream-video', prompt: 'fixture', seconds: 4, size: '1280x720' }
    });
    expect(created.statusCode, created.body).toBe(202);
    expect(created.json().model).toBe('video/upstream-video');
    const id = created.json().id;
    for (let n = 0; n < 20; n++) {
      if (
        (await pool.query('SELECT record FROM model_video_jobs WHERE id=$1', [id])).rows[0]?.record
          .upstreamTaskId
      )
        break;
      await delay(250);
    }
    expect(sends.filter((s) => s === 'POST /v1/videos')).toHaveLength(1);
    await api.app.close();
    api = await buildApp(config, { modelProviderFetch: fetchImpl });
    await api.app.ready();
    for (let n = 0; n < 40; n++) {
      const res = await api.app.inject({
        method: 'GET',
        url: `/api/llm/v1/videos/${id}`,
        headers: { authorization: `Bearer ${token}` }
      });
      expect(res.statusCode, res.body).toBe(200);
      if (res.json().delivery === 'ready') break;
      await delay(250);
    }
    const result = await api.app.inject({
      method: 'GET',
      url: `/api/llm/v1/videos/${id}/content`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.body).toBe('durable-video');
    expect(sends.filter((s) => s === 'POST /v1/videos')).toHaveLength(1);
    const management = await api.app.inject({
      method: 'GET',
      url: `/api/v1/models/${video.data.id}/video-jobs?scope=own`,
      headers
    });
    expect(management.statusCode, management.body).toBe(200);
    expect(management.json().data).toMatchObject([{ id, status: 'succeeded' }]);
    expect(
      (await pool.query('SELECT request_id FROM usage_events WHERE request_id=$1', [id])).rowCount
    ).toBe(1);
  }, 60000);
});
