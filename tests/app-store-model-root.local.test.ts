import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

// Break caught: the real local root cannot publish a credential-free authored descriptor.
it('captures and explicitly publishes a real local model descriptor without credentials or inference', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-store-model-root-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    server: { host: '127.0.0.1', port: 4310 },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_model_store'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'terminal'),
    hostKey: {
      id: 'isolated-model-store',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, options);
    const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' };
    const boot = await host.app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-host',
      headers: {
        ...headers,
        'x-keeco-local-bootstrap': '1',
        'x-keeco-local-proof': host.issueLocalBootstrapProof()
      }
    });
    expect(boot.statusCode, boot.body).toBe(200);
    const authorized = { ...headers, cookie: String(boot.headers['set-cookie']).split(';')[0]! };
    const forbidden = await host.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=own&enterpriseId=foreign',
      headers: authorized,
      payload: { providerKey: 'denied', name: 'Denied', baseUrl: 'https://example.test' }
    });
    expect(forbidden.statusCode, forbidden.body).toBe(403);
    const conflict = await host.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=own',
      headers: authorized,
      payload: {
        providerKey: 'conflict',
        name: 'Denied',
        baseUrl: 'https://example.test',
        enterpriseId: 'other'
      }
    });
    expect(conflict.statusCode, conflict.body).toBe(400);
    const provider = await host.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=own',
      headers: authorized,
      payload: {
        providerKey: 'descriptor-provider',
        name: 'Private provider',
        baseUrl: 'https://private-model.example.test/v1'
      }
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const created = await host.app.inject({
      method: 'POST',
      url: '/api/v1/models?scope=own',
      headers: authorized,
      payload: {
        providerId: provider.json().data.id,
        modelId: 'declared-model',
        upstreamModelId: 'upstream',
        name: 'Declared model',
        protocolCapabilities: { 'openai.chat': { tools: true } }
      }
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().data.id;
    const manual = await host.app.inject({
      method: 'POST',
      url: `/api/v1/models/routes?scope=own&id=${id}`,
      headers: authorized,
      payload: {
        providerId: provider.json().data.id,
        upstreamModelId: 'second',
        protocol: 'openai.embeddings'
      }
    });
    expect(manual.statusCode, manual.body).toBe(201);
    const routeId = manual.json().data.id;
    const changed = await host.app.inject({
      method: 'POST',
      url: `/api/v1/model-routes/update?scope=own&routeId=${routeId}`,
      headers: authorized,
      payload: { weight: 7 }
    });
    expect(changed.statusCode, changed.body).toBe(200);
    const capture = await host.app.inject({
      method: 'POST',
      url: `/api/v1/models/${id}/descriptor-revisions`,
      headers: authorized,
      payload: {}
    });
    expect(capture.statusCode, capture.body).toBe(201);
    expect(capture.json().descriptorRevisionId).toMatch(/^[0-9a-f-]{14}7[0-9a-f-]+$/);
    expect(capture.body).not.toContain('private-model.example.test');
    const before = await host.app.inject({
      method: 'GET',
      url: '/api/v1/plugin-resources/management/items',
      headers: authorized
    });
    expect(before.body).not.toContain('Declared model');
    const url = `/api/v1/models/${id}/store-publications`;
    const payload = {
      descriptorRevisionId: capture.json().descriptorRevisionId,
      idempotencyKey: 'first-model-publication'
    };
    const published = await host.app.inject({ method: 'POST', url, headers: authorized, payload });
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json().item).toMatchObject({
      kind: 'model',
      visibility: 'owner',
      owner: { kind: 'local-owner' }
    });
    expect(published.body).not.toContain('private-model.example.test');
    const deleted = await host.app.inject({
      method: 'POST',
      url: `/api/v1/model-routes/delete?scope=own&routeId=${routeId}`,
      headers: authorized,
      payload: {}
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    const nextCapture = await host.app.inject({
      method: 'POST',
      url: `/api/v1/models/${id}/descriptor-revisions`,
      headers: authorized,
      payload: {}
    });
    expect(nextCapture.statusCode, nextCapture.body).toBe(201);
    await host.close();
    host = await startPersonalLocal(config, options);
    const replay = await host.app.inject({ method: 'POST', url, headers: authorized, payload });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(published.json());
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
