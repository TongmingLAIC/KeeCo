import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  ConversionService,
  SqlConversionAuditWriter,
  SqlConversionStore,
  SqlConversionTransactor,
  sealExperience,
  type ConversionActor,
  type ConversionJob,
  type ConversionServiceDeps,
  type ExperienceSnapshot
} from '@keeco/conversion';

const TEST_DATABASE = resolve('.local/test-database.yaml');
const describeP21e = existsSync(TEST_DATABASE) ? describe : describe.skip;

const FIXED_NOW = new Date('2026-01-01T00:00:00Z');
const ACTOR: ConversionActor = { tenantId: 'tenant-1', userId: 'user-1' };

interface P21eDatabase {
  readonly schema: string;
  readonly pool: Pool;
  reopen(): Promise<Pool>;
  close(): Promise<void>;
}

async function openP21eDatabase(): Promise<P21eDatabase> {
  const fileConfig = await loadConfig(TEST_DATABASE);
  if (!fileConfig.database) throw new Error('Integration database is not configured');
  const schema = `p21e_${randomBytes(5).toString('hex')}`;
  const scoped: DatabaseConfig = { ...fileConfig.database, schema, maxConnections: 5 };
  const pools: Pool[] = [];
  const admin = createPool({ ...scoped, maxConnections: 2 }, () => {});
  try {
    const client = await admin.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(
        await readFile(resolve('migrations/0044_capability_conversion.sql'), 'utf8')
      );
    } finally {
      client.release();
    }
  } catch (error) {
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await admin.end().catch(() => undefined);
    throw error;
  }
  const pool = createPool(scoped, () => {});
  pools.push(pool);
  return {
    schema,
    pool,
    reopen: async () => {
      const reopened = createPool(scoped, () => {});
      pools.push(reopened);
      return reopened;
    },
    close: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      for (const opened of pools) await opened.end().catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  };
}

function fixtureExperience(tenantId: string, ownerUserId: string): ExperienceSnapshot {
  const raw = JSON.parse(
    readFileSync('tests/fixtures/conversion/experience-snapshot.json', 'utf8')
  ) as {
    input: Record<string, unknown>;
  };
  const input = raw.input as unknown as ExperienceSnapshot & {
    acceptance: { occurredAt: string };
  };
  return sealExperience({
    ...input,
    tenantId,
    ownerUserId,
    version: 0,
    id: '',
    digest: '',
    acceptance: { ...input.acceptance, occurredAt: new Date(input.acceptance.occurredAt) }
  } as unknown as ExperienceSnapshot);
}

function makeJob(over: Partial<ConversionJob> = {}): ConversionJob {
  return {
    tenantId: 'tenant-1',
    id: randomBytes(8).toString('hex'),
    ownerUserId: 'user-1',
    targetKind: 'agent',
    prompt: '把费用报销流程做成一个智能体',
    experience: null,
    status: 'queued',
    sandboxId: '',
    serviceName: '',
    taskId: '',
    runId: '',
    agentId: '',
    collaborationId: '',
    grantId: '',
    route: 'platform_native',
    reasonCode: 'simple_structured_prompt',
    policyRevisionId: 'conversion-route.tlaic.io/v1',
    policyDigest: 'sha256:conversion-route-v1',
    agentSlotBindingRef: '',
    authoringPluginKey: '',
    externalExecution: { taskId: '', queueId: '', runId: '', traceId: '' },
    resultText: '',
    productId: '',
    productName: '',
    productRevision: '',
    writeReceipt: {
      tenantId: 'tenant-1',
      operationId: '',
      idempotencyKey: '',
      definitionDigest: '',
      occurredAt: null
    },
    lastError: '',
    idempotencyKey: '',
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    events: [],
    leaseOwner: '',
    leaseUntil: null,
    ...over
  };
}

describeP21e('P21e PG integration (exclusive throwaway schema)', () => {
  let db: P21eDatabase;
  let store: SqlConversionStore;

  beforeAll(async () => {
    db = await openP21eDatabase();
    store = new SqlConversionStore(postgresEngine(db.pool, { detached: true }));
  });

  afterAll(async () => {
    await db.close();
  });

  it('round-trips a job row with all legacy fields and the lease columns', async () => {
    const job = makeJob({
      id: 'job-roundtrip',
      status: 'waiting_product',
      runId: 'run-1',
      collaborationId: 'col-1',
      agentId: 'agent-constructor',
      grantId: 'grant-1',
      agentSlotBindingRef: 'grant-1|agent-constructor||platform_native',
      authoringPluginKey: 'agent_authoring',
      externalExecution: { taskId: 't1', queueId: 'q1', runId: 'er1', traceId: 'tr1' }
    });
    await store.insertJob(job);
    const loaded = await store.getJob('tenant-1', 'job-roundtrip');
    expect(loaded.status).toBe('waiting_product');
    expect(loaded.externalExecution).toEqual(job.externalExecution);
    expect(loaded.route).toBe('platform_native');
    expect(loaded.leaseOwner).toBe('');
    expect(loaded.leaseUntil).toBeNull();
    expect(loaded.events).toEqual([]);
    await expect(store.getJob('tenant-1', 'missing')).rejects.toMatchObject({
      code: 'conversion_job_not_found'
    });
  });

  it('round-trips the experience snapshot jsonb with its CHECK enforced', async () => {
    const experience = fixtureExperience('tenant-1', 'user-1');
    await store.insertJob(
      makeJob({ id: 'job-exp', targetKind: 'skill', experience, idempotencyKey: 'exp-key' })
    );
    const loaded = await store.getJob('tenant-1', 'job-exp');
    expect(loaded.experience?.digest).toBe(experience.digest);
    expect(loaded.experience?.goals).toHaveLength(2);
    // The tenant/owner pin lives in the table CHECK, not just the code.
    await expect(
      db.pool.query(
        `INSERT INTO capability_conversion_jobs
           (tenant_id, id, owner_user_id, target_kind, prompt, status, created_at, updated_at, experience_snapshot)
         VALUES ('tenant-1', 'job-evil', 'user-1', 'skill', 'p', 'queued', now(), now(),
                 jsonb_build_object('version','1','tenantId','tenant-9','ownerUserId','user-1',
                   'digest', $1, 'id','experience:x','matterId','m','acceptance','{}'::jsonb))`,
        [experience.digest]
      )
    ).rejects.toThrow();
    await expect(
      store.getJobByIdempotencyKey('tenant-1', 'user-1', 'exp-key')
    ).resolves.toMatchObject({ id: 'job-exp' });
  });

  it('maps the idempotency unique index to a conflict', async () => {
    await store.insertJob(makeJob({ id: 'job-a', idempotencyKey: 'dup-key' }));
    await expect(
      store.insertJob(makeJob({ id: 'job-b', idempotencyKey: 'dup-key' }))
    ).rejects.toMatchObject({ kind: 'conflict', code: 'conversion_idempotency_conflict' });
    // A different owner may reuse the key (the index is owner-scoped).
    await store.insertJob(
      makeJob({ id: 'job-c', ownerUserId: 'user-2', idempotencyKey: 'dup-key' })
    );
  });

  it('updates the mutable projection and replaces events transactionally', async () => {
    await store.insertJob(makeJob({ id: 'job-upd' }));
    const transactor = new SqlConversionTransactor(postgresEngine(db.pool, { detached: true }));
    const audit = new SqlConversionAuditWriter(postgresEngine(db.pool, { detached: true }));
    await transactor.within(async (tx) => {
      await store.updateJob(
        makeJob({
          id: 'job-upd',
          status: 'waiting_product',
          runId: 'run-9',
          updatedAt: new Date('2026-01-01T00:01:00Z')
        }),
        tx
      );
      await store.replaceEvents(
        'tenant-1',
        'job-upd',
        [
          {
            kind: 'runQueued',
            seq: 1,
            occurredAt: FIXED_NOW,
            runId: 'run-9',
            taskId: '',
            agentId: '',
            text: '',
            toolName: '',
            filePath: '',
            terminal: false
          }
        ],
        tx
      );
      await audit.record(
        {
          tenantId: 'tenant-1',
          actorUserId: 'user-1',
          action: 'conversion.job.start',
          resourceId: 'job-upd',
          payload: { runId: 'run-9' },
          at: FIXED_NOW
        },
        tx
      );
    });
    const loaded = await store.getJob('tenant-1', 'job-upd');
    expect(loaded.status).toBe('waiting_product');
    expect(loaded.runId).toBe('run-9');
    expect(loaded.events).toHaveLength(1);
    expect(loaded.events[0]).toMatchObject({ kind: 'runQueued', seq: 1, runId: 'run-9' });
    const auditRows = await db.pool.query(
      `SELECT action FROM capability_conversion_audit_log WHERE resource_id = 'job-upd'`
    );
    expect(auditRows.rows).toEqual([{ action: 'conversion.job.start' }]);
  });

  it('rolls back job and audit together when the transaction fails', async () => {
    await store.insertJob(makeJob({ id: 'job-tx' }));
    const transactor = new SqlConversionTransactor(postgresEngine(db.pool, { detached: true }));
    await expect(
      transactor.within(async (tx) => {
        await store.updateJob(makeJob({ id: 'job-tx', status: 'failed', lastError: 'x' }), tx);
        throw new Error('simulated audit failure');
      })
    ).rejects.toThrow('simulated audit failure');
    expect((await store.getJob('tenant-1', 'job-tx')).status).toBe('queued');
  });

  it('claims active jobs under an exclusive lease', async () => {
    // Lease claims are schema-wide by design (recovery drives each job under
    // its own tenant/owner), so this case needs an empty table: give it its
    // own throwaway schema via the same harness path.
    const isolated = await openP21eDatabase();
    try {
      const isolatedStore = new SqlConversionStore(
        postgresEngine(isolated.pool, { detached: true })
      );
      await isolatedStore.insertJob(makeJob({ id: 'job-claim-1', status: 'waiting_product' }));
      await isolatedStore.insertJob(makeJob({ id: 'job-claim-2', status: 'completed' }));
      await isolatedStore.insertJob(makeJob({ id: 'job-claim-3', status: 'cancelling' }));
      const until = new Date(FIXED_NOW.getTime() + 30_000);
      const claimed = await isolatedStore.claimActiveJobs('instance-a', FIXED_NOW, until, 10);
      expect(claimed.map((job) => job.id).sort()).toEqual(['job-claim-1', 'job-claim-3']);
      // Held leases are invisible to another sweeper.
      expect(await isolatedStore.claimActiveJobs('instance-b', FIXED_NOW, until, 10)).toEqual([]);
      // Release is owner-checked; the correct owner frees the row.
      await isolatedStore.releaseLease('tenant-1', 'job-claim-1', 'instance-b');
      expect(await isolatedStore.claimActiveJobs('instance-b', FIXED_NOW, until, 10)).toEqual([]);
      await isolatedStore.releaseLease('tenant-1', 'job-claim-1', 'instance-a');
      expect(
        (await isolatedStore.claimActiveJobs('instance-b', FIXED_NOW, until, 10)).map(
          (job) => job.id
        )
      ).toEqual(['job-claim-1']);
      // An expired lease is reclaimable by anyone; both held rows expire together.
      const later = new Date(until.getTime() + 1000);
      const reclaimed = await isolatedStore.claimActiveJobs(
        'instance-a',
        later,
        new Date(later.getTime() + 30_000),
        10
      );
      expect(reclaimed.map((job) => job.id).sort()).toEqual(['job-claim-1', 'job-claim-3']);
    } finally {
      await isolated.close();
    }
  });

  it('persists across pool reopen (rows are on disk, not per-connection)', async () => {
    await store.insertJob(
      makeJob({ id: 'job-persist', status: 'waiting_product', runId: 'run-p' })
    );
    const reopened = await db.reopen();
    const reread = await new SqlConversionStore(
      postgresEngine(reopened, { detached: true })
    ).getJob('tenant-1', 'job-persist');
    expect(reread.status).toBe('waiting_product');
    expect(reread.runId).toBe('run-p');
  });

  it('drives the full service lifecycle against PG: create → complete → audit chain', async () => {
    const deps: ConversionServiceDeps = {
      store: new SqlConversionStore(postgresEngine(db.pool, { detached: true })),
      transactor: new SqlConversionTransactor(postgresEngine(db.pool, { detached: true })),
      audit: new SqlConversionAuditWriter(postgresEngine(db.pool, { detached: true })),
      sources: null,
      experience: null,
      native: {
        supports: (kind) => kind === 'skill',
        build: async () => ({
          kind: 'skill',
          id: 'skill-pg-1',
          name: '报销',
          revision: 'draft:1',
          definitionDigest: `sha256:${'a'.repeat(64)}`
        })
      },
      constructionAgents: null,
      collaboration: null,
      canceller: null,
      receipts: null,
      products: null,
      now: () => FIXED_NOW,
      newId: () => 'job-pg-lifecycle'
    };
    const service = new ConversionService(deps);
    const job = await service.create(ACTOR, {
      targetKind: 'skill',
      prompt: '沉淀报销技能',
      attachmentIds: [],
      sandboxId: '',
      serviceName: '',
      idempotencyKey: 'pg-life',
      experience: null
    });
    expect(job.status).toBe('waiting_product');
    // Idempotent replay hits the PG unique index path.
    const replay = await service.create(ACTOR, {
      targetKind: 'skill',
      prompt: '沉淀报销技能',
      attachmentIds: [],
      sandboxId: '',
      serviceName: '',
      idempotencyKey: 'pg-life',
      experience: null
    });
    expect(replay.id).toBe('job-pg-lifecycle');
    await service.sweepOnce();
    const completed = await service.getJob(ACTOR, job.id);
    expect(completed.status).toBe('completed');
    expect(completed.productId).toBe('skill-pg-1');
    const auditRows = await db.pool.query(
      `SELECT action FROM capability_conversion_audit_log WHERE resource_id = 'job-pg-lifecycle' ORDER BY id`
    );
    expect(auditRows.rows.map((row: { action: string }) => row.action)).toEqual([
      'conversion.job.create',
      'conversion.job.start',
      'conversion.job.complete'
    ]);
    service.close();
    await service.drain();
  });
});
