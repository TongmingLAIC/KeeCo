import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { SqliteIdentityStore } from '@keeco/identity';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { ArtifactService, SqliteArtifactMetaStore, FsBlobStore } from '@keeco/artifacts';
import { SqliteBudgetReservations, QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import { UsageMeter } from '@keeco/usage';
import {
  SqliteVideoJobStore,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  type VideoJob
} from '@keeco/model-gateway';
import { createGovernedVideoGateway } from '@keeco/execution-plane';
import { SqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture(
  protocol: 'omniroute.video-job' | 'runway.video' = 'omniroute.video-job',
  requiredTags?: string[]
) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-video-contract-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
  cleanups.push(() => db.close());
  await SqliteIdentityStore.open(db);
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: true,
    managementScope: 'platform' as const
  };
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials }),
    policy
  );
  const provider = await service.createProvider(actor, {
    providerKey: 'video',
    name: 'Video contract',
    baseUrl: 'https://provider.example.test/v1',
    apiKey: 'fixture-only',
    spendLimitMicros: 100000000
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
    inferencePricing: { [protocol]: { unit: 'video_second', pricePerUnit: '0.125' } }
  };
  await store.updateModel(actor.tenantId, model.id, { pricing });
  let clock = Date.now();
  const requests: Array<{ url: string; method: string; headers: Headers }> = [];
  let reply: (url: string, method: string) => Response = (_, method) =>
    method === 'POST'
      ? Response.json({ id: 'job_123', status: 'queued' })
      : Response.json({ id: 'job_123', status: 'completed', usage: { video_seconds: 4 } });
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    requests.push({ url: String(url), method, headers: new Headers(init?.headers) });
    if (String(url).endsWith('/content'))
      return new Response('video-fixture-bytes', { headers: { 'content-type': 'video/mp4' } });
    return reply(String(url), method);
  };
  let jobs = await SqliteVideoJobStore.open(db);
  let ledger = await SqliteUsageStore.open(db);
  let reservations = new SqliteBudgetReservations(db);
  await reservations.initialize();
  const artifactsFor = async () => {
    const meta = new SqliteArtifactMetaStore(db);
    await meta.initialize();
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
      jobs = await SqliteVideoJobStore.open(db);
      ledger = await SqliteUsageStore.open(db);
      reservations = new SqliteBudgetReservations(db);
      await reservations.initialize();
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
    f.advance(29_999);
    await f.gateway.tick();
    expect(polls).toBe(1);
    f.advance(1);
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
