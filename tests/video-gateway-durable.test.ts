import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { importManifestPackage } from '@keeco/imports';
import { SqliteDatabase } from '@keeco/storage/local';
import { openSqliteIdentityStore } from '@keeco/identity';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ArtifactService,
  FsBlobStore,
  SqlArtifactMetaStore,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { sqliteEngine } from '@keeco/storage';
import { openSqliteBudgetReservations, QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import { UsageMeter } from '@keeco/usage';
import {
  openSqliteVideoJobStore,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ModelServiceOwner,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  type VideoJob
} from '@keeco/model-gateway';
import { createGovernedVideoGateway } from '@keeco/execution-plane';
import { registerNativeVideoRoutes } from '../apps/api/src/gateway-video.js';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture(
  protocol:
    | 'omniroute.video-job'
    | 'runway.video'
    | 'ark.video'
    | 'video.generations' = 'omniroute.video-job',
  requiredTags?: string[],
  adapterOverride = '',
  adapterManifest = (manifest: string) => manifest
) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-video-contract-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
  cleanups.push(() => db.close());
  await openSqliteIdentityStore(db);
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: true,
    managementScope: 'platform' as const
  };
  const store = new InMemoryModelCatalogStore();
  const installVideoAdapter = async (extra = '') => {
    const owner = new ModelServiceOwner();
    const { supply } = importManifestPackage([
      {
        path: 'keeco.yaml',
        content: Buffer.from(
          adapterManifest(await readFile('examples/model-video-provider/keeco.yaml', 'utf8'))
        )
      },
      {
        path: 'video.js',
        content: Buffer.from(
          (await readFile('examples/model-video-provider/video.js', 'utf8')) + extra
        )
      }
    ]);
    const context = { actor, acquisitionKey: newEntityId(), component: supply.components[0]! };
    await owner.acquire(context);
    const release = () => owner.release(context);
    cleanups.push(release);
    return release;
  };
  const release =
    protocol === 'video.generations' ? await installVideoAdapter(adapterOverride) : undefined;
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl: vi.fn<typeof fetch>() }),
    policy
  );
  const provider = await service.createProvider(actor, {
    providerKey: 'video',
    name: 'Video contract',
    baseUrl:
      protocol === 'ark.video'
        ? 'https://ark.cn-beijing.volces.com/api/v3'
        : protocol === 'video.generations'
          ? 'https://video.atlas.example/api'
          : 'https://provider.example.test/v1',
    apiKey: 'fixture-only',
    spendLimitMicros: protocol === 'ark.video' ? null : 100000000
  });
  const model = await service.createModel(actor, {
    providerId: provider.id,
    modelId: 'video-contract',
    name: 'Video contract',
    protocol,
    upstreamModelId: 'fixture-video'
  });
  const pricing = {
    currency: 'CNY',
    ...(protocol === 'ark.video' ? { inputPer1k: '0', outputPer1k: '0.5' } : {}),
    inferencePricing: {
      [protocol]:
        protocol === 'ark.video'
          ? { unit: 'token', reserveQuantity: 1000 }
          : { unit: 'video_second', pricePerUnit: '0.125' }
    }
  };
  await store.updateModel(actor.tenantId, model.id, { pricing });
  let clock = Date.now();
  const requests: Array<{ url: string; method: string; headers: Headers; body?: unknown }> = [];
  let reply: (url: string, method: string) => Response = (_, method) =>
    method === 'POST'
      ? Response.json({ id: 'job_123', status: 'queued' })
      : Response.json({ id: 'job_123', status: 'completed', usage: { video_seconds: 4 } });
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    requests.push({
      url: String(url),
      method,
      headers: new Headers(init?.headers),
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {})
    });
    if (String(url).endsWith('/content'))
      return new Response('video-fixture-bytes', { headers: { 'content-type': 'video/mp4' } });
    return reply(String(url), method);
  };
  let jobs = await openSqliteVideoJobStore(db, (fact) =>
    new SqlArtifactMetaStore(sqliteEngine(db)).publicationOwners(fact)
  );
  let ledger = await openSqliteUsageStore(db);
  let reservations = await openSqliteBudgetReservations(db);
  const artifactsFor = async () => {
    const meta = await openSqliteArtifactMetaStore(db);
    return new ArtifactService(meta, new FsBlobStore(join(directory, 'objects')));
  };
  let artifacts = await artifactsFor();
  const build = () =>
    createGovernedVideoGateway({
      ...(requiredTags
        ? {
            graphs: {
              get: async () => ({
                graph: {
                  modelId: model.id,
                  protocols: ['video.generations', protocol],
                  edges: ['video.generations', protocol].flatMap((ingressProtocol) =>
                    ['video.generations', protocol].map((upstreamProtocol) => ({
                      ingressProtocol,
                      upstreamProtocol,
                      strategy:
                        ingressProtocol === 'video.generations' && upstreamProtocol === protocol
                          ? 'pass'
                          : 'reject'
                    }))
                  ),
                  routing: { version: 1, requiredTags }
                }
              })
            }
          }
        : {}),
      store,
      credentials,
      policy,
      jobs,
      artifacts,
      fetchImpl,
      ...(protocol === 'ark.video' || protocol === 'video.generations'
        ? { fetchMedia: fetchImpl }
        : {}),
      quotaGuard: new QuotaGuard({ ...createInMemoryRateWindows(), reservations }),
      usageMeter: new UsageMeter(ledger, { pricingFor: async () => pricing }),
      traceSink: {
        write: async (record) => {
          traces.push(record);
        }
      },
      now: () => clock
    });
  const traces: unknown[] = [];
  let gateway = build();
  const input = {
    model: model.id,
    prompt: 'A deterministic protocol fixture',
    seconds: 4,
    size: '1280x720'
  };
  return {
    actor,
    release,
    installVideoAdapter,
    store,
    model,
    provider,
    service,
    credentials,
    policy,
    input,
    requests,
    traces,
    get gateway() {
      return gateway;
    },
    get jobs() {
      return jobs;
    },
    get ledger() {
      return ledger;
    },
    get reservations() {
      return reservations;
    },
    get artifacts() {
      return artifacts;
    },
    get db() {
      return db;
    },
    advance: (ms = 6000) => {
      clock += ms;
    },
    reply: (value: typeof reply) => {
      reply = value;
    },
    async restart() {
      await db.close();
      db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
      jobs = await openSqliteVideoJobStore(db, (fact) =>
        new SqlArtifactMetaStore(sqliteEngine(db)).publicationOwners(fact)
      );
      ledger = await openSqliteUsageStore(db);
      reservations = await openSqliteBudgetReservations(db);
      artifacts = await artifactsFor();
      gateway = build();
    },
    async mutate(id: string, change: (job: VideoJob) => void) {
      const job = await jobs.claim(clock, 600000, id);
      expect(job).not.toBeNull();
      change(job!);
      job!.leaseUntil = 0;
      expect(await jobs.save(job!, clock)).toBe(true);
    }
  };
}

describe('native durable video gateway', () => {
  it.each(['metadata', 'redirect'])(
    'downloads a signed video by %s without forwarding credentials',
    async (mode) => {
      const metadata = mode === 'metadata';
      const f = await fixture(
        'video.generations',
        undefined,
        metadata
          ? '\nconst normalize = globalThis.response; globalThis.response = input => { if(input.operation === "file") return {body:{url:input.body.link}}; const result = normalize(input); if (input.body.file) result.body.file_id = input.body.file; return result; };'
          : '',
        (manifest) =>
          manifest
            .replace(
              'authentication: x-api-key',
              'authentication: x-api-key\n            headers: { X-DashScope-Async: enable }'
            )
            .replace(
              'contentPath: /files',
              metadata
                ? 'filePath: /files\n              statusQuery: task_id'
                : 'contentPath: /files\n              contentSuffix: content\n              statusMethod: POST\n              statusField: requestId'
            )
      );
      const base = 'https://video.atlas.example/api';
      const media = 'https://media.atlas.example/clip.mp4?sig=private';
      f.reply((url) => {
        if (f.requests.length === 1) return Response.json({ job: 'job1', state: 'pending' });
        if (url.startsWith(base + '/renders'))
          return Response.json({ job: 'job1', state: 'ready', seconds: 4, file: 'file2' });
        if (url === media)
          return new Response('video', { headers: { 'content-type': 'video/mp4' } });
        return metadata ? Response.json({ link: media }) : Response.redirect(media, 302);
      });
      const task = await f.gateway.create(f.actor, f.input, 'video-media');
      await f.gateway.tick();
      f.advance();
      await f.gateway.tick();
      expect(await f.gateway.get(f.actor, task.id)).toMatchObject({
        delivery: 'ready',
        billing: 'recorded'
      });
      expect(f.requests.map((request) => request.url)).toEqual([
        base + '/renders',
        base + (metadata ? '/renders?task_id=job1' : '/renders'),
        base + (metadata ? '/files?file_id=file2' : '/files/job1/content?index=0'),
        media
      ]);
      expect(f.requests.map(({ headers }) => headers.get('x-api-key'))).toEqual([
        'fixture-only',
        'fixture-only',
        'fixture-only',
        null
      ]);
      expect(f.requests.map(({ headers }) => headers.get('X-DashScope-Async'))).toEqual([
        'enable',
        null,
        null,
        null
      ]);
      expect(f.requests[1]?.body).toEqual(metadata ? undefined : { requestId: 'job1' });
      expect(JSON.stringify(await f.jobs.get(task.id))).not.toContain('sig=private');
    }
  );
  it('recovers an installed video adapter and delivers authenticated content plus a public last frame', async () => {
    const f = await fixture('video.generations');
    const base = 'https://video.atlas.example/api';
    const frameUrl = 'https://media.atlas.example/last.png?sig=private';
    f.reply((url, method) => {
      if (method === 'POST') return Response.json({ job: 'task_1', state: 'pending', percent: 15 });
      if (url === base + '/files/task_1')
        return new Response('video', { headers: { 'content-type': 'video/mp4' } });
      if (url === frameUrl)
        return new Response('frame', { headers: { 'content-type': 'image/png' } });
      return Response.json({ job: 'task_1', state: 'ready', seconds: 4, preview: frameUrl });
    });
    const frame = { type: 'base64', media_type: 'image/png', data: 'Zmlyc3Q=' };
    const input = { ...f.input, image: frame, lastFrame: frame, returnLastFrame: true };
    const created = await f.gateway.create(f.actor, input, 'adapter-restart');
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, created.id)).toMatchObject({
      status: 'running',
      progress: 15,
      canCancel: true
    });
    expect(f.requests[0]).toMatchObject({
      url: base + '/renders',
      body: {
        engine: 'fixture-video',
        text: input.prompt,
        duration: 4,
        first: frame,
        last: frame,
        preview: true
      }
    });
    await f.release!();
    await f.restart();
    await f.installVideoAdapter();
    f.advance();
    await f.gateway.tick();
    const result = await f.gateway.get(f.actor, created.id);
    expect(result).toMatchObject({
      status: 'succeeded',
      billing: 'recorded',
      delivery: 'ready',
      lastFrameDelivery: 'ready'
    });
    expect(f.requests.map(({ url }) => url)).toEqual([
      base + '/renders',
      base + '/renders/task_1',
      base + '/files/task_1',
      frameUrl
    ]);
    expect(f.requests.map(({ headers }) => headers.get('x-api-key'))).toEqual([
      'fixture-only',
      'fixture-only',
      'fixture-only',
      null
    ]);
    expect(f.requests.every(({ headers }) => !headers.has('authorization'))).toBe(true);
    expect(JSON.stringify(await f.jobs.get(created.id))).not.toMatch(
      /sig=private|fixture-only|globalThis|deterministic protocol fixture/
    );
    expect(await f.ledger.list(f.actor.tenantId)).toMatchObject([
      { requestId: created.id, costDecimal: '0.500000000000' }
    ]);
    const api = Fastify();
    cleanups.push(() => api.close());
    registerNativeVideoRoutes(api, '/v1', async () => f.actor, { videoGateway: f.gateway });
    expect((await api.inject('/v1/videos/' + created.id + '/content')).body).toBe('video');
    expect((await api.inject('/v1/videos/' + created.id + '/last-frame')).body).toBe('frame');
  });

  it('persists an asynchronous adapter cancellation and polls without reissuing DELETE', async () => {
    const f = await fixture('video.generations');
    f.reply((_url, method) =>
      method === 'DELETE'
        ? new Response(null, { status: 202 })
        : Response.json({
            job: 'task_1',
            state: method === 'POST' ? 'pending' : 'stopped',
            seconds: 1
          })
    );
    const job = await f.gateway.create(f.actor, f.input, 'adapter-cancel');
    await f.gateway.tick();
    await f.gateway.cancel(f.actor, job.id);
    await f.gateway.tick();
    await f.restart();
    f.advance();
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, job.id)).toMatchObject({ status: 'cancelled' });
    expect(f.requests.map(({ method }) => method)).toEqual(['POST', 'DELETE', 'GET']);
    expect(f.requests[1]?.url).toBe('https://video.atlas.example/api/renders/task_1');
  });

  it('refuses an adapter replacement before submit and while polling an accepted task', async () => {
    const f = await fixture('video.generations');
    f.reply(() => Response.json({ job: 'task_1', state: 'pending' }));
    const accepted = await f.gateway.create(f.actor, f.input, 'adapter-accepted');
    await f.gateway.tick();
    const queued = await f.gateway.create(f.actor, f.input, 'adapter-not-yet-sent');
    await f.release!();
    await f.installVideoAdapter('\n');
    f.advance();
    await f.gateway.tick();
    expect(f.requests).toHaveLength(1);
    expect(await f.gateway.get(f.actor, queued.id)).toMatchObject({
      status: 'failed',
      errorCode: 'video_admission_refused'
    });
    expect(await f.gateway.get(f.actor, accepted.id)).toMatchObject({
      status: 'running',
      errorCode: 'video_poll_retry'
    });
  });

  it('rejects mismatched ids and unsafe public links before artifact download', async () => {
    const f = await fixture(
      'video.generations',
      undefined,
      `
      const adapt = globalThis.response;
      globalThis.response = input => {
        const result = adapt(input);
        if (input.body.unsafe) result.body.url = 'https://unreported.example/video';
        return result;
      };
    `
    );
    f.reply(() => Response.json({ job: 'task_1', state: 'pending' }));
    const job = await f.gateway.create(f.actor, f.input, 'adapter-untrusted');
    await f.gateway.tick();
    for (const result of [
      { job: 'other_task', state: 'ready' },
      { job: 'task_1', state: 'ready', unsafe: true },
      { job: 'task_1', state: 'ready', clip: 'http://unsafe.example/video' }
    ]) {
      f.reply(() => Response.json(result));
      f.advance(300_000);
      await f.gateway.tick();
      expect(await f.gateway.get(f.actor, job.id)).toMatchObject({
        status: 'running',
        errorCode: 'video_poll_retry'
      });
    }
    expect(f.requests).toHaveLength(4);
    expect(await f.ledger.list(f.actor.tenantId)).toHaveLength(0);
  });

  it('renews a signed URL after restart without forwarding credentials or billing twice', async () => {
    const f = await fixture('video.generations');
    const media = 'https://media.atlas.example/clip.mp4?sig=';
    let lookup = 0;
    f.reply((url) => {
      if (!url.startsWith(media))
        return Response.json({ job: 'task_1', state: 'ready', clip: media + ++lookup, seconds: 4 });
      return lookup === 1
        ? new Response(null, { status: 403 })
        : new Response('clip', { headers: { 'content-type': 'video/mp4' } });
    });
    const job = await f.gateway.create(f.actor, f.input, 'signed-recovery');
    await f.gateway.tick();
    const saved = await f.jobs.get(job.id);
    expect(saved).toMatchObject({
      state: 'succeeded',
      delivery: 'pending',
      observation: { result: { kind: 'provider-lookup' } }
    });
    expect(JSON.stringify(saved)).not.toContain(media);
    await f.restart();
    f.advance(60_000);
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, job.id)).toMatchObject({ delivery: 'ready' });
    expect(f.requests.map(({ url }) => url)).toEqual([
      'https://video.atlas.example/api/renders',
      media + '1',
      'https://video.atlas.example/api/renders/task_1',
      media + '2'
    ]);
    for (const request of f.requests.filter(({ url }) => url.startsWith(media)))
      expect([...request.headers]).toEqual([]);
    expect(await f.ledger.list(f.actor.tenantId)).toHaveLength(1);
  });

  it('recovers a Seedance task by its upstream ID and settles tokens while delivering both artifacts', async () => {
    const f = await fixture('ark.video');
    const endpoint = 'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks';
    const videoUrl = 'https://media.example.test/video.mp4';
    const frameUrl = 'https://media.example.test/frame.png';
    let frameDownloads = 0;
    f.reply((url, method) => {
      if (method === 'POST') return Response.json({ id: 'cgt_fixture' });
      if (url === videoUrl)
        return new Response('video fixture', { headers: { 'content-type': 'video/mp4' } });
      if (url === frameUrl)
        return ++frameDownloads === 1
          ? new Response(null, { status: 503 })
          : new Response('frame fixture', { headers: { 'content-type': 'image/png' } });
      return Response.json({
        id: 'cgt_fixture',
        status: 'succeeded',
        content: { video_url: videoUrl, last_frame_url: frameUrl },
        usage: { completion_tokens: 228, total_tokens: 228 }
      });
    });
    const frame = { type: 'base64', media_type: 'image/png', data: 'Zmlyc3Q=' };
    const job = await f.gateway.create(
      f.actor,
      {
        ...f.input,
        image: frame,
        lastFrame: { ...frame, data: 'bGFzdA==' },
        returnLastFrame: true
      },
      'seedance-recovery'
    );
    await f.gateway.tick();
    expect((await f.jobs.get(job.id))?.upstreamTaskId).toBe('cgt_fixture');
    expect(f.requests[0]).toMatchObject({
      method: 'POST',
      url: endpoint,
      body: {
        model: 'fixture-video',
        content: [
          { type: 'text', text: f.input.prompt },
          {
            type: 'image_url',
            role: 'first_frame',
            image_url: { url: 'data:image/png;base64,Zmlyc3Q=' }
          },
          {
            type: 'image_url',
            role: 'last_frame',
            image_url: { url: 'data:image/png;base64,bGFzdA==' }
          }
        ],
        duration: 4,
        resolution: '720p',
        ratio: 'adaptive',
        return_last_frame: true
      }
    });
    expect(f.requests[0]?.headers.get('authorization')).toBe('Bearer fixture-only');
    await expect(f.gateway.cancel(f.actor, job.id)).rejects.toMatchObject({
      code: 'video_cancel_unsupported'
    });
    await f.restart();
    f.advance();
    await f.gateway.tick();
    const pending = await f.gateway.get(f.actor, job.id);
    expect(pending).toMatchObject({
      status: 'succeeded',
      billing: 'recorded',
      artifactId: expect.any(String),
      lastFrameDelivery: 'pending'
    });
    const primary = await f.gateway.content(f.actor, job.id);
    expect(primary.record.mediaType).toBe('video/mp4');
    await primary.reader.close();
    const persisted = JSON.stringify(await f.jobs.get(job.id));
    expect(persisted).not.toContain(videoUrl);
    expect(persisted).not.toContain(frameUrl);

    await f.restart();
    f.advance(60_000);
    await f.gateway.tick();
    const completed = await f.gateway.get(f.actor, job.id);
    expect(completed).toMatchObject({
      delivery: 'ready',
      artifactId: pending.artifactId,
      lastFrameDelivery: 'ready',
      lastFrameArtifactId: expect.any(String)
    });
    const api = Fastify();
    cleanups.push(() => api.close());
    registerNativeVideoRoutes(api, '/v1', async () => f.actor, { videoGateway: f.gateway });
    const lastFrame = await api.inject(`/v1/videos/${job.id}/last-frame`);
    expect(lastFrame.statusCode).toBe(200);
    expect(lastFrame.headers['content-type']).toBe('image/png');
    expect(lastFrame.body).toBe('frame fixture');
    expect(
      await f.jobs.retained({
        artifactId: completed.lastFrameArtifactId!,
        digest: null,
        blobKey: null
      })
    ).toBe(true);
    expect(f.requests.map(({ url }) => url)).toEqual([
      endpoint,
      `${endpoint}/cgt_fixture`,
      videoUrl,
      frameUrl,
      `${endpoint}/cgt_fixture`,
      frameUrl
    ]);
    expect(
      f.requests
        .filter(({ url }) => url === videoUrl || url === frameUrl)
        .every(({ headers }) => !headers.has('authorization'))
    ).toBe(true);
    expect(await f.ledger.list(f.actor.tenantId)).toMatchObject([
      { requestId: job.id, usage: { completionTokens: 228 }, costDecimal: '0.114000000000' }
    ]);
  });

  it('ends Seedance delivery when the upstream download window expires', async () => {
    const f = await fixture('ark.video');
    f.reply((url, method) => {
      if (method === 'POST') return Response.json({ id: 'cgt_fixture' });
      if (url === 'https://media.example.test/expired.mp4')
        return new Response(null, { status: 503 });
      return Response.json({
        id: 'cgt_fixture',
        status: 'succeeded',
        content: { video_url: 'https://media.example.test/expired.mp4' },
        usage: { completion_tokens: 228 }
      });
    });
    const job = await f.gateway.create(f.actor, f.input, 'seedance-expiry');
    await f.gateway.tick();
    f.advance();
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, job.id)).toMatchObject({
      delivery: 'pending',
      billing: 'recorded'
    });
    await f.restart();
    f.advance(24 * 60 * 60 * 1000);
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, job.id)).toMatchObject({
      status: 'succeeded',
      delivery: 'unavailable',
      billing: 'recorded',
      errorCode: 'video_output_expired'
    });
    expect(f.requests).toHaveLength(3);
    expect((await f.jobs.get(job.id))?.nextPollAt).toBeNull();
  });

  it('keeps a delivered Seedance video when only its last frame expires', async () => {
    const f = await fixture('ark.video');
    const videoUrl = 'https://media.example.test/video.mp4';
    const frameUrl = 'https://media.example.test/frame.png';
    f.reply((url, method) => {
      if (method === 'POST') return Response.json({ id: 'cgt_fixture' });
      if (url === videoUrl)
        return new Response('video fixture', { headers: { 'content-type': 'video/mp4' } });
      if (url === frameUrl) return new Response(null, { status: 503 });
      return Response.json({
        id: 'cgt_fixture',
        status: 'succeeded',
        content: { video_url: videoUrl, last_frame_url: frameUrl },
        usage: { completion_tokens: 228 }
      });
    });
    const job = await f.gateway.create(
      f.actor,
      { ...f.input, returnLastFrame: true },
      'seedance-frame-expiry'
    );
    await f.gateway.tick();
    f.advance();
    await f.gateway.tick();
    f.advance(24 * 60 * 60 * 1000);
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, job.id)).toMatchObject({
      status: 'succeeded',
      delivery: 'ready',
      artifactId: expect.any(String),
      lastFrameDelivery: 'unavailable',
      errorCode: null
    });
  });

  it('refuses Seedance dispatch to a provider outside the registered endpoint', async () => {
    const f = await fixture('ark.video');
    await f.service.updateProvider(f.actor, f.provider.id, {
      baseUrl: 'https://different.example.test/api/v3',
      apiKey: 'new-fixture'
    });
    await expect(
      f.gateway.create(f.actor, f.input, 'seedance-foreign-endpoint')
    ).rejects.toMatchObject({
      code: 'model_route_unavailable'
    });
    expect(f.requests).toEqual([]);
  });

  it('resumes the accepted task after SQLite restart, records once and retains streamed artifacts', async () => {
    const f = await fixture();
    const created = await f.gateway.create(f.actor, f.input, 'create-1');
    expect((await f.gateway.create(f.actor, f.input, 'create-1')).id).toBe(created.id);
    await expect(
      f.gateway.create(f.actor, { ...f.input, prompt: 'changed' }, 'create-1')
    ).rejects.toMatchObject({ code: 'video_idempotency_conflict' });
    await f.gateway.tick();
    expect((await f.jobs.get(created.id))?.upstreamTaskId).toBe('job_123');
    expect(await f.reservations.usage(f.actor.tenantId, `provider:${f.provider.id}:cost`)).toEqual({
      charged: 0,
      reserved: 500000
    });
    await f.restart();
    f.advance();
    await f.gateway.tick();
    const completed = await f.gateway.get(f.actor, created.id);
    expect(completed).toMatchObject({
      status: 'succeeded',
      delivery: 'ready',
      billing: 'recorded'
    });
    expect(f.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(await f.ledger.list(f.actor.tenantId)).toMatchObject([
      {
        requestId: created.id,
        logicalRequestId: created.id,
        costDecimal: '0.500000000000',
        measurements: [
          { unit: 'video-second', quantity: '4' },
          { unit: 'request', quantity: '1' }
        ]
      }
    ]);
    const row = (await f.jobs.get(created.id))!;
    expect(row.binding.provider.credentialRef).toBe('');
    expect(JSON.stringify(completed)).not.toContain('provider.example');
    expect(
      await f.jobs.retained({
        artifactId: row.artifactId!,
        digest: row.artifactDigest ?? null,
        blobKey: row.artifactBlobKey ?? null
      })
    ).toBe(true);
    const { reader } = await f.gateway.content(f.actor, created.id);
    expect(Buffer.from((await reader.next()).value!).toString()).toBe('video-fixture-bytes');
    await reader.close();
    expect(
      (await f.db.query('SELECT action FROM identity_audit_log WHERE resource_id=?', [created.id]))
        .rows.length
    ).toBeGreaterThan(2);
    await expect(
      f.gateway.get({ ...f.actor, userId: newEntityId() }, created.id)
    ).rejects.toMatchObject({ code: 'video_not_found' });
    // Receipt write succeeded, host crashed before marking the job settled: replay is idempotent.
    await f.db.query('UPDATE model_video_jobs SET next_poll_at=0 WHERE id=?', [created.id]);
    await f.mutate(created.id, (job) => {
      job.state = 'settling';
      job.nextPollAt = 0;
    });
    await f.restart();
    await f.gateway.tick();
    expect(await f.ledger.list(f.actor.tenantId)).toHaveLength(1);
    expect(await f.reservations.usage(f.actor.tenantId, `provider:${f.provider.id}:cost`)).toEqual({
      charged: 500000,
      reserved: 0
    });
  });
  it('does not resubmit an ambiguous POST and retains its unresolved spend hold', async () => {
    const f = await fixture();
    f.reply(() => {
      throw new Error('upstream response lost');
    });
    const job = await f.gateway.create(f.actor, f.input, 'uncertain');
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, job.id)).toMatchObject({
      status: 'outcome_unknown',
      billing: 'unconfirmed'
    });
    await f.restart();
    f.advance(900000);
    await f.gateway.tick();
    expect(f.requests).toHaveLength(1);
    expect(await f.reservations.usage(f.actor.tenantId, `provider:${f.provider.id}:cost`)).toEqual({
      charged: 0,
      reserved: 500000
    });
  });
  it('recovers a submitting row without an upstream ID conservatively', async () => {
    const f = await fixture();
    const job = await f.gateway.create(f.actor, f.input, 'crashed-submit');
    await f.mutate(job.id, (row) => {
      row.state = 'submitting';
      row.nextPollAt = 0;
    });
    await f.restart();
    await f.gateway.tick();
    expect((await f.gateway.get(f.actor, job.id)).status).toBe('outcome_unknown');
    expect(f.requests).toHaveLength(0);
  });
  it('cancels queued work without sending or charging', async () => {
    const f = await fixture();
    const job = await f.gateway.create(f.actor, f.input, 'queued-cancel');
    await f.gateway.cancel(f.actor, job.id);
    await f.restart();
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, job.id)).toMatchObject({
      status: 'cancelled',
      billing: 'recorded'
    });
    expect(f.requests).toHaveLength(0);
    expect(await f.reservations.usage(f.actor.tenantId, `provider:${f.provider.id}:cost`)).toEqual({
      charged: 0,
      reserved: 0
    });
  });
  it('persists cancellation intent, cancels Runway remotely and keeps unknown cancellation costs', async () => {
    const f = await fixture('runway.video');
    f.reply((_, method) =>
      method === 'POST' ? Response.json({ id: 'job_123' }) : new Response(null, { status: 204 })
    );
    const job = await f.gateway.create(f.actor, f.input, 'remote-cancel');
    await f.gateway.tick();
    await f.gateway.cancel(f.actor, job.id);
    await f.restart();
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, job.id)).toMatchObject({
      status: 'cancelled',
      billing: 'unconfirmed'
    });
    expect(f.requests.map((r) => r.method)).toEqual(['POST', 'DELETE']);
    expect(f.requests[1]?.url).toBe('https://provider.example.test/v1/tasks/job_123');
    expect(f.requests[0]?.headers.get('x-runway-version')).toBe('2024-11-06');
  });
  it('refuses unsupported upstream cancellation without hiding the ongoing task', async () => {
    const f = await fixture();
    const job = await f.gateway.create(f.actor, f.input, 'unsupported-cancel');
    await f.gateway.tick();
    await expect(f.gateway.cancel(f.actor, job.id)).rejects.toMatchObject({
      code: 'video_cancel_unsupported'
    });
    expect((await f.jobs.get(job.id))?.cancelRequested).toBe(false);
  });
  it('backs off poll rejections without retrying generation and resumes after restart', async () => {
    const f = await fixture();
    let polls = 0;
    f.reply((_, method) =>
      method === 'POST'
        ? Response.json({ id: 'job_123', status: 'queued' })
        : ++polls === 1
          ? new Response(null, { status: 429, headers: { 'retry-after': '60' } })
          : Response.json({ id: 'job_123', status: 'completed', usage: { video_seconds: 4 } })
    );
    const job = await f.gateway.create(f.actor, f.input, 'poll-retry');
    await f.gateway.tick();
    f.advance();
    await f.gateway.tick();
    expect(await f.gateway.get(f.actor, job.id)).toMatchObject({
      status: 'running',
      errorCode: 'video_poll_retry'
    });
    await f.restart();
    f.advance(30_000);
    await f.gateway.tick();
    expect(polls).toBe(1);
    f.advance(30_000);
    await f.gateway.tick();
    expect((await f.gateway.get(f.actor, job.id)).status).toBe('succeeded');
    expect(f.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });
  it('refuses a queued video after its route loses a required tag', async () => {
    const f = await fixture('omniroute.video-job', ['eu']);
    const [route] = await f.service.listRoutes(f.actor, f.model.id);
    await f.service.updateRoute(f.actor, route!.id, { complianceTags: ['eu'] });
    const { id } = await f.gateway.create(f.actor, f.input, 'tags');
    await f.service.updateRoute(f.actor, route!.id, { complianceTags: [] });
    await f.gateway.tick();
    expect((await f.jobs.get(id))?.state).toBe('failed');
    expect(f.requests).toHaveLength(0);
  });
  it('rechecks authorization and gateway-key provenance before queued dispatch', async () => {
    const f = await fixture();
    const job = await f.gateway.create(
      { ...f.actor, gatewayKeyId: newEntityId() },
      f.input,
      'revoked'
    );
    await f.gateway.tick();
    expect((await f.jobs.get(job.id))?.state).toBe('failed');
    expect(f.requests).toHaveLength(0);
    const another = await f.gateway.create(f.actor, f.input, 'policy');
    vi.spyOn(f.policy, 'canUse').mockResolvedValue(false);
    await f.gateway.tick();
    expect((await f.jobs.get(another.id))?.state).toBe('failed');
    expect(f.requests).toHaveLength(0);
  });
  it('fences expired leases and racing owners in durable SQLite storage', async () => {
    const f = await fixture();
    const job = await f.gateway.create(f.actor, f.input, 'leases');
    const now = Date.now() + 1;
    const first = await f.jobs.claim(now, 1000);
    expect(first?.id).toBe(job.id);
    expect(await f.jobs.claim(now, 1000)).toBeNull();
    const second = await f.jobs.claim(now + 1000, 1000);
    expect(second?.leaseToken).not.toBe(first?.leaseToken);
    expect(await f.jobs.save(first!, now + 1001)).toBe(false);
    expect(await f.jobs.save(second!, now + 1001)).toBe(true);
  });
});

it('keeps private result URLs behind the public-media boundary without resubmitting generation', async () => {
  const f = await fixture();
  f.reply((_, method) =>
    Response.json({
      id: 'job_123',
      status: method === 'POST' ? 'queued' : 'completed',
      url: 'https://127.0.0.1/private-video',
      usage: { video_seconds: 4 }
    })
  );
  const task = await f.gateway.create(f.actor, f.input, 'private-result');
  await f.gateway.tick();
  f.advance();
  await f.gateway.tick();
  expect(await f.gateway.get(f.actor, task.id)).toMatchObject({
    status: 'succeeded',
    delivery: 'pending',
    errorCode: 'video_delivery_retry'
  });
  expect(f.requests).toHaveLength(2);
  expect(await f.ledger.list(f.actor.tenantId)).toHaveLength(1);
});

it('routes Agent video create, poll and cancel through the same durable task identity', async () => {
  const { createModelMediaOperation } = await import('@keeco/plugins/model-routing');
  const { documentModelMediaReader, documentModelOutputWriter } =
    await import('@keeco/execution-plane');
  const f = await fixture('runway.video');
  const native = vi.fn();
  const validate = vi.fn(async () => {});
  const attachments = {} as import('@keeco/document').DocumentAttachments;
  const run = {
    id: newEntityId(),
    input: {
      principal: { tenantId: f.actor.tenantId, subject: { kind: 'user', id: f.actor.userId } }
    }
  } as import('@keeco/agent-runtime').RunRecord;
  const invoke = createModelMediaOperation(
    native,
    attachments,
    documentModelMediaReader(attachments),
    documentModelOutputWriter(attachments),
    validate,
    f.gateway
  );
  const created = await invoke(run, {
    model: f.model.id,
    protocol: 'video.generations',
    parameters: {
      action: 'create',
      requestKey: 'agent-video',
      prompt: 'fixture',
      seconds: 4,
      size: '1280x720'
    }
  });
  const replay = await invoke(run, {
    model: f.model.id,
    protocol: 'video.generations',
    parameters: {
      action: 'create',
      requestKey: 'agent-video',
      prompt: 'fixture',
      seconds: 4,
      size: '1280x720'
    }
  });
  expect(replay.id).toBe(created.id);
  expect(native).not.toHaveBeenCalled();
  expect(
    await invoke(run, {
      model: f.model.id,
      protocol: 'video.generations',
      parameters: { action: 'get', jobId: created.id }
    })
  ).toMatchObject({ id: created.id, status: 'queued' });
  await invoke(run, {
    model: f.model.id,
    protocol: 'video.generations',
    parameters: { action: 'cancel', jobId: created.id }
  });
  await f.gateway.tick();
  expect((await f.gateway.get(f.actor, String(created.id))).status).toBe('cancelled');
  expect(f.requests).toHaveLength(0);
  expect(validate).toHaveBeenCalled();
});

it('ignores a late cancellation after completion instead of requeueing terminal work', async () => {
  const f = await fixture();
  const task = await f.gateway.create(f.actor, f.input, 'late-cancel');
  await f.gateway.tick();
  f.advance();
  await f.gateway.tick();
  await f.jobs.cancel(task.id, f.actor, Date.now());
  const record = await f.jobs.get(task.id);
  expect(record?.cancelRequested).toBe(false);
  expect(record?.nextPollAt).toBeNull();
  expect(record?.input.prompt).toBe('');
  expect(await f.gateway.tick()).toBe(0);
});

it('does not publish an artifact owned by another user after an idempotency collision', async () => {
  const f = await fixture();
  const job = await f.gateway.create(f.actor, f.input, 'artifact-collision');
  const stored = (await f.jobs.get(job.id))!;
  await f.artifacts.put({
    tenantId: f.actor.tenantId,
    createdBy: newEntityId(),
    name: `video-${job.id}.mp4`,
    mediaType: 'video/mp4',
    idempotencyKey: `model-video:${job.id}:${stored.reservationId}`,
    content: (async function* () {
      yield new TextEncoder().encode('wrong-owner');
    })()
  });
  await f.gateway.tick();
  f.advance();
  await f.gateway.tick();
  const result = await f.gateway.get(f.actor, job.id);
  expect(result.delivery).toBe('pending');
  expect(result.artifactId).toBeNull();
  await expect(f.gateway.content(f.actor, job.id)).rejects.toMatchObject({
    code: 'video_result_not_ready'
  });
});

it('carries jobs stored before the state and reservation columns', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-video-columns-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
  cleanups.push(() => db.close());
  await openSqliteIdentityStore(db);
  await db.migrate('model-video-jobs', 1, [
    {
      sql: `CREATE TABLE model_video_jobs (
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,model_identifier TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)),version INTEGER NOT NULL DEFAULT 0,
      next_poll_at INTEGER,lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0,cancel_requested INTEGER NOT NULL DEFAULT 0,
      UNIQUE(tenant_id,user_id,idempotency_key))`
    },
    {
      sql: 'CREATE INDEX model_video_jobs_due ON model_video_jobs(next_poll_at,lease_until) WHERE next_poll_at IS NOT NULL'
    },
    { sql: 'CREATE INDEX model_video_jobs_owner ON model_video_jobs(tenant_id,user_id,id DESC)' }
  ]);
  const principal = { tenantId: newEntityId(), userId: newEntityId() };
  const record = (state: VideoJob['state']) => ({
    id: newEntityId(),
    principal,
    state,
    reservationId: newEntityId(),
    idempotencyKey: state
  });
  const running = record('running');
  const finished = record('succeeded');
  for (const job of [running, finished])
    await db.query(
      'INSERT INTO model_video_jobs(id,tenant_id,user_id,model_identifier,idempotency_key,record,next_poll_at,lease_token,lease_until) VALUES(?,?,?,?,?,?,?,?,?)',
      [
        job.id,
        principal.tenantId,
        principal.userId,
        'model',
        job.idempotencyKey,
        JSON.stringify(job),
        job === running ? 5 : null,
        'lease',
        9
      ]
    );
  const artifact = {
    tenantId: principal.tenantId,
    createdBy: principal.userId,
    idempotencyKey: `model-video:${finished.id}:${finished.reservationId}`
  };
  let owners = [artifact];
  for (let opened = 0; opened < 2; opened += 1) {
    const jobs = await openSqliteVideoJobStore(db, async () => owners);
    expect(await jobs.get(running.id)).toMatchObject({ ...running, version: 0, leaseUntil: 9 });
    expect(await jobs.nextPollAt(0)).toBe(9);
    owners = [artifact];
    expect(await jobs.retained({ artifactId: 'a', digest: null, blobKey: null })).toBe(true);
    owners = [{ ...artifact, createdBy: newEntityId() }];
    expect(await jobs.retained({ artifactId: 'a', digest: null, blobKey: null })).toBe(false);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
  }
  const jobs = await openSqliteVideoJobStore(db, async () => []);
  await jobs.cancel(finished.id, principal, 20);
  await jobs.cancel(running.id, principal, 20);
  expect((await jobs.get(finished.id))?.cancelRequested).toBe(false);
  expect((await jobs.get(running.id))?.cancelRequested).toBe(true);
  expect(
    (
      await db.query('SELECT resource_id FROM identity_audit_log WHERE action=?', [
        'model.video.cancel'
      ])
    ).rows
  ).toEqual([{ resource_id: running.id }]);
  expect((await jobs.claim(20, 10))?.id).toBe(running.id);
  expect(await jobs.claim(20, 10)).toBeNull();
});
