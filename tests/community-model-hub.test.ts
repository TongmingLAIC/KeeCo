import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import {
  CommunityModelHub,
  registerCommunityModelHubRoutes
} from '../apps/api/src/community-model-hub.js';
import { unavailableHostFeatures } from '../apps/api/src/host-feature-availability.js';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b, 'en'))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
const payload = {
  schemaVersion: 'community.model-hub/v1',
  providers: [],
  models: [],
  protocols: []
};
const catalog = {
  ...payload,
  revision: createHash('sha256').update(canonical(payload)).digest('hex')
};
const config = (cacheFile: string) => ({
  origin: 'http://community.test',
  publicUrl: 'http://community.test/hub/models',
  cacheFile,
  timeoutMs: 100,
  freshMs: 1000,
  maxStaleMs: 60_000
});
const response = (now: number, state = 'live') =>
  new Response(
    JSON.stringify({ catalog, meta: { state, checkedAt: new Date(now).toISOString() } })
  );

describe('Community Model Hub consumption', () => {
  it('coalesces requests, persists last-good data, fails stale and recovers through ETag', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'model-hub-'));
    let now = 100000,
      calls = 0,
      down = false;
    const request: typeof fetch = async (_url, options) => {
      calls++;
      if (down) throw new Error('unavailable');
      return (options?.headers as Record<string, string>)['If-None-Match']
        ? new Response(null, { status: 304 })
        : response(now);
    };
    try {
      const hub = new CommunityModelHub(config(join(dir, 'catalog.json')), request, () => now);
      const views = await Promise.all(Array.from({ length: 12 }, () => hub.read()));
      expect(calls).toBe(1);
      expect(views[0]!.meta.state).toBe('live');
      now += 2000;
      down = true;
      expect((await hub.read()).meta.state).toBe('stale');
      expect((await hub.read()).meta.checkedAt).toBe(views[0]!.meta.checkedAt);
      expect(calls).toBe(2);
      const restarted = new CommunityModelHub(
        config(join(dir, 'catalog.json')),
        request,
        () => now
      );
      expect((await restarted.read()).catalog.revision).toBe(catalog.revision);
      now += 20000;
      down = false;
      expect((await hub.read()).meta.state).toBe('live');
      now += 61000;
      down = true;
      await expect(hub.read()).rejects.toThrow('community_model_hub_unavailable');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('verifies publisher extensions on the wire and after cache reload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'model-hub-extension-'));
    const cfg = config(join(dir, 'catalog.json'));
    const now = Date.now();
    const extended = { ...payload, publisherExtension: { version: 1 } };
    const revision = createHash('sha256').update(canonical(extended)).digest('hex');
    const wireResponse = (version: number) =>
      new Response(
        JSON.stringify({
          catalog: { ...extended, publisherExtension: { version }, revision },
          meta: { state: 'live', checkedAt: new Date(now).toISOString() }
        })
      );
    try {
      const live = await new CommunityModelHub(
        cfg,
        async () => wireResponse(1),
        () => now
      ).read();
      expect(live.catalog).toEqual({ ...payload, revision });
      const restarted = new CommunityModelHub(
        cfg,
        async () => new Response(null, { status: 503 }),
        () => now + 2000
      );
      expect((await restarted.read()).catalog).toEqual(live.catalog);
      const tampered = new CommunityModelHub(
        config(join(dir, 'other.json')),
        async () => wireResponse(2),
        () => now
      );
      await expect(tampered.read()).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('rejects malformed, oversized, corrupt and unauthenticated snapshots without inventing an empty live directory', async () => {
    for (const value of [
      {},
      {
        catalog: { ...catalog, revision: 'a'.repeat(64) },
        meta: { state: 'live', checkedAt: new Date().toISOString() }
      }
    ]) {
      const hub = new CommunityModelHub(
        config('/nonexistent/model-hub-test.json'),
        async () => new Response(JSON.stringify(value))
      );
      await expect(hub.read()).rejects.toThrow();
    }
    const large = new CommunityModelHub(
      config('/nonexistent/model-hub-test.json'),
      async () => new Response('x'.repeat(16_777_217))
    );
    await expect(large.read()).rejects.toThrow();
  });
  it('does not refresh freshness from a degraded upstream', async () => {
    const hub = new CommunityModelHub(
      config('/nonexistent/model-hub-test.json'),
      async () => response(100000, 'stale'),
      () => 120000
    );
    const value = await hub.read();
    expect(value.meta.state).toBe('stale');
    expect(value.meta.checkedAt).toBe(new Date(100000).toISOString());
  });
  it('shares authority across all compatibility routes and moves writes without changing executable catalog', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'model-hub-routes-'));
    const app = Fastify();
    const hub = new CommunityModelHub(config(join(dir, 'cache.json')), async () =>
      response(Date.now())
    );
    registerCommunityModelHubRoutes(app, hub, (req) =>
      req.headers.authorization === 'test' ? { userId: 'test' } : null
    );
    try {
      for (const url of [
        '/api/center/v1/model-specs',
        '/api/v1/model-specs',
        '/api/self/v1/maas/model-specs',
        '/api/v1/protocol-specs',
        '/api/self/v1/maas/protocol-specs'
      ]) {
        expect((await app.inject({ url })).statusCode).toBe(401);
        const result = await app.inject({ url, headers: { authorization: 'test' } });
        expect(result.statusCode).toBe(200);
        expect(result.json().meta.revision).toBe(catalog.revision);
      }
      const moved = await app.inject({
        method: 'POST',
        url: '/api/center/v1/model-specs',
        headers: { authorization: 'test' },
        payload: { apiKey: 'not-forwarded' }
      });
      expect(moved.statusCode).toBe(409);
      expect(moved.json().error.code).toBe('model_assets_managed_in_community');
      expect(
        (await app.inject({ url: '/api/v1/model-hub', headers: { authorization: 'test' } })).json()
          .catalog.revision
      ).toBe(catalog.revision);
      expect(unavailableHostFeatures(app)).not.toContain('communityModelHub');
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('answers without a configured hub: reads refuse, writes point nowhere and the host reports the facility absent', async () => {
    const app = Fastify();
    registerCommunityModelHubRoutes(app, null, (req) =>
      req.headers.authorization === 'test' ? { userId: 'test' } : null
    );
    try {
      for (const url of [
        '/api/v1/model-hub',
        '/api/self/v1/maas/model-specs',
        '/api/v1/protocol-specs'
      ]) {
        expect((await app.inject({ url })).statusCode).toBe(401);
        const result = await app.inject({ url, headers: { authorization: 'test' } });
        expect(result.statusCode).toBe(503);
        expect(result.headers['retry-after']).toBe('15');
        expect(result.json()).toMatchObject({
          error: { code: 'community_model_hub_unavailable' }
        });
      }
      const moved = await app.inject({
        method: 'POST',
        url: '/api/center/v1/model-specs',
        headers: { authorization: 'test' },
        payload: { apiKey: 'not-forwarded' }
      });
      expect(moved.statusCode).toBe(409);
      expect(moved.json().error).toMatchObject({
        code: 'model_assets_managed_in_community',
        publicUrl: null
      });
      expect(unavailableHostFeatures(app)).toContain('communityModelHub');
    } finally {
      await app.close();
    }
  });
});
