import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  SqlVideoJobStore
} from '@keeco/model-gateway';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { createGovernedVideoGateway } from '@keeco/execution-plane';
import { SqlBudgetReservations, QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import { WebUsageLedger, UsageMeter } from '@keeco/usage';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
const configPath = process.env.KEECO_TEST_DATABASE_CONFIG;
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
describe.skipIf(!configPath)('durable video on isolated PostgreSQL', () => {
  it('uses migrations, owner idempotency, competing leases, existing usage/audit and artifact retention', async () => {
    const config = await loadConfig(configPath!);
    const pool = await openMigratedTestPool(config.database!, cleanups);
    const directory = await mkdtemp(join(tmpdir(), 'keeco-video-pg-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const actor = {
      tenantId: newEntityId(),
      userId: newEntityId(),
      admin: true,
      managementScope: 'platform' as const
    };
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Video fixture','organization')",
      [actor.tenantId]
    );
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
      name: 'Video',
      baseUrl: 'https://video.example.test/v1',
      apiKey: 'fixture',
      spendLimitMicros: 10000000
    });
    const model = await service.createModel(actor, {
      providerId: provider.id,
      modelId: 'video',
      name: 'Video',
      protocol: 'omniroute.video-job',
      upstreamModelId: 'upstream'
    });
    const pricing = {
      currency: 'CNY',
      inferencePricing: { 'omniroute.video-job': { unit: 'video_second', pricePerUnit: '0.1' } }
    };
    await store.updateModel(actor.tenantId, model.id, { pricing });
    const jobs = new SqlVideoJobStore(postgresEngine(pool, { detached: true }), (fact) =>
        new SqlArtifactMetaStore(
          postgresEngine(pool),
          postgresIsolatedEngine(pool)
        ).publicationOwners(fact)
      ),
      ledger = new WebUsageLedger(pool),
      reservations = new SqlBudgetReservations(postgresEngine(pool, { detached: true }));
    let clock = Date.now();
    let sends = 0;
    const artifacts = new ArtifactService(
      new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
      new FsBlobStore(directory)
    );
    const options = {
      store,
      credentials,
      policy,
      jobs,
      artifacts,
      now: () => clock,
      quotaGuard: new QuotaGuard({ ...createInMemoryRateWindows(), reservations }),
      usageMeter: new UsageMeter(ledger, { pricingFor: async () => pricing }),
      traceSink: null,
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith('/content'))
          return new Response('video', { headers: { 'content-type': 'video/mp4' } });
        if (init?.method === 'POST') {
          sends++;
          return Response.json({ id: 'task', status: 'queued' });
        }
        return Response.json({ id: 'task', status: 'completed', usage: { video_seconds: 4 } });
      }) as typeof fetch
    };
    let gateway = createGovernedVideoGateway(options);
    const input = { model: model.id, prompt: 'fixture', seconds: 4, size: '1280x720' };
    const created = await Promise.all(
      Array.from({ length: 4 }, () => gateway.create(actor, input, 'same-key'))
    );
    expect(new Set(created.map((r) => r.id)).size).toBe(1);
    const first = await jobs.claim(clock, 1000);
    expect(await jobs.claim(clock, 1000)).toBeNull();
    const second = await jobs.claim(clock + 1000, 1000);
    expect(await jobs.save(first!, clock + 1001)).toBe(false);
    second!.leaseUntil = 0;
    expect(await jobs.save(second!, clock + 1001)).toBe(true);
    clock += 2000;
    await gateway.tick();
    expect(sends).toBe(1);
    gateway = createGovernedVideoGateway({ ...options, jobs });
    clock += 6000;
    await gateway.tick();
    const result = await gateway.get(actor, created[0]!.id);
    expect(result).toMatchObject({ status: 'succeeded', delivery: 'ready' });
    expect(await ledger.list(actor.tenantId)).toMatchObject([
      { requestId: result.id, costDecimal: '0.400000000000' }
    ]);
    const record = (await jobs.get(result.id))!;
    expect(
      await jobs.retained({
        artifactId: record.artifactId!,
        digest: record.artifactDigest!,
        blobKey: record.artifactBlobKey!
      })
    ).toBe(true);
    expect(
      (await pool.query('SELECT 1 FROM identity_audit_log WHERE resource_id=$1', [result.id]))
        .rowCount
    ).toBeGreaterThan(2);
    expect(await jobs.list({ ...actor, userId: newEntityId() })).toEqual([]);
    const flood = await Promise.allSettled(
      Array.from({ length: 25 }, (_, i) => gateway.create(actor, input, `queued-${i}`))
    );
    expect(flood.filter((r) => r.status === 'fulfilled')).toHaveLength(20);
    expect((await jobs.list(actor)).filter((r) => r.state === 'queued')).toHaveLength(20);
  });
});
