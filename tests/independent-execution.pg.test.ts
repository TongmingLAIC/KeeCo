import { randomBytes } from 'node:crypto';
import { writableColumns } from './helpers/record-copy.js';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import {
  acquireRuntimeAdmission,
  createPool,
  databaseStatus,
  postgresEngine
} from '@keeco/storage';
import {
  AgentRunService,
  EchoModelAdapter,
  LocalTrustedTarget,
  PgRunStore
} from '@keeco/agent-runtime';
import { SqlAutomationStore } from '@keeco/automation';
import { PgSessionAdmission, SqlSessionResourceStore, pgSessionStore } from '@keeco/session';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { InMemoryModelCatalogStore } from '@keeco/model-gateway';
import { PgWorkflowRuntime } from '../packages/execution-plane/src/harness/workflow-runtime.js';
import {
  OutboundDispatcher,
  OutboundService,
  SqlOutboundStore,
  type OutboundCipher
} from '@keeco/channels';
import { migrateTestSchema, testDatabaseConfigPath } from './helpers/bounded-test-database.js';

const suite = existsSync(testDatabaseConfigPath) ? describe : describe.skip;
suite('independent APIs sharing business data', () => {
  let config: DatabaseConfig;
  let admin: Pool;
  let a: Pool;
  let b: Pool;
  const cipher: OutboundCipher = {
    seal: async (bytes) => bytes.toString('base64'),
    open: async (text) => Buffer.from(text, 'base64')
  };
  beforeAll(async () => {
    const loaded = await loadConfig(testDatabaseConfigPath);
    config = { ...loaded.database!, schema: `execution_${randomBytes(6).toString('hex')}` };
    admin = createPool(config, () => {});
    await migrateTestSchema(admin, config.schema);
    a = createPool(config, () => {}, 'api-a');
    b = createPool(config, () => {}, 'api-b');
  }, 60000);
  afterAll(async () => {
    await Promise.all([a?.end(), b?.end()]);
    if (admin) {
      await admin.query(`DROP SCHEMA "${config.schema}" CASCADE`);
      await admin.end();
    }
  });
  function runtime(pool: Pool, authority: string) {
    return new AgentRunService({
      store: new PgRunStore(pool),
      targets: [new LocalTrustedTarget(new EchoModelAdapter(), [])],
      authority,
      scope: { tenantId: 'tenant', workspaceId: 'workspace' },
      workerId: authority
    });
  }
  it('B and an old unscoped consumer cannot claim A; restarting A resumes the same run', async () => {
    const origin = runtime(a, 'api-a');
    const submitted = await origin.submit({
      idempotencyKey: 'owned-run',
      prompt: 'owned execution',
      tools: []
    });
    if (submitted.outcome === 'refused') throw Error(submitted.reason);
    const id = submitted.run.id;
    const other = runtime(b, 'api-b');
    await other.recover();
    await other.dispatchAll();
    expect(await new PgRunStore(b).getRun(id)).not.toBeNull();
    expect(await new PgRunStore(b).listActiveRunIds(100)).not.toContain(id);
    expect(
      await new PgRunStore(admin).claimDispatch({
        workerId: 'old',
        leaseTtlMs: 1000,
        now: new Date()
      })
    ).toBeNull();
    await expect(
      admin.query('UPDATE agent_outbox SET claimed=true WHERE run_id=$1', [id])
    ).rejects.toThrow('another service');
    const restarted = createPool(config, () => {}, 'api-a');
    try {
      const resumed = runtime(restarted, 'api-a');
      await resumed.recover();
      await resumed.dispatchAll();
      expect((await new PgRunStore(restarted).getRun(id))?.status).toBe('succeeded');
      const claims = (
        await admin.query('SELECT DISTINCT claimed_by FROM agent_outbox WHERE run_id=$1', [id])
      ).rows;
      expect(claims).toEqual([{ claimed_by: 'api-a' }]);
      // A generated column takes DEFAULT only, so the copy names the writable columns.
      const callColumns = (await writableColumns(a, 'agent_calls')).map((name) => `"${name}"`);
      for (const round of [1, 2])
        await a.query(
          `INSERT INTO agent_calls
             (id, run_id, task_id, kind, status, capability_id, capability_version, input,
              idempotency_key, generation, attempt_count, side_effect, created_at, updated_at)
           SELECT $2, run_id, task_id, 'tool', status, capability_id, capability_version, $3,
                  $4, generation, attempt_count, side_effect, created_at, updated_at
           FROM agent_calls WHERE run_id=$1 AND kind='model' LIMIT 1`,
          [
            id,
            `filtered-tool-${round}`,
            JSON.stringify({ round, toolCallId: `t${round}` }),
            `filtered-key-${round}`
          ]
        );
      const current = await new PgRunStore(a).listCalls(id, undefined, {
        kind: 'tool',
        generation: 1,
        round: 2
      });
      expect(current.map((c) => c.id)).toEqual(['filtered-tool-2']);
      expect(
        await new PgRunStore(a).listCalls(id, ['failed'], { kind: 'tool', generation: 1, round: 2 })
      ).toEqual([]);
    } finally {
      await restarted.end();
    }
  });
  it('creates a new owned session through real admission with the default title before title generation', async () => {
    const store = new PgSessionAdmission(a);
    const draft = await store.createDraft('tenant', 'new-owner', 60000, new Date());
    const result = await store.accept({
      tenantId: 'tenant',
      workspaceId: 'workspace',
      actor: { type: 'human', id: 'new-owner' },
      submissionToken: draft.submissionToken,
      payloadDigest: 'new-title',
      kind: 'advance',
      content: 'Agent Memory 研究回归',
      now: new Date()
    });
    expect(result.outcome).toBe('accepted');
    if (result.outcome !== 'accepted') throw Error(result.outcome);
    expect(
      (await a.query('SELECT title,execution_scope FROM sessions WHERE id=$1', [result.sessionId]))
        .rows
    ).toEqual([{ title: '新的会话', execution_scope: 'api-a' }]);
  });
  it('only an explicit submission can adopt an idle session; pending work blocks transfer', async () => {
    const sessionId = 'idle-adoption';
    const scope = { tenantId: 'tenant' };
    await pgSessionStore(a).createSession({
      sessionId,
      ...scope,
      workspaceId: 'workspace',
      ownerType: 'human',
      ownerId: 'owner',
      title: 'idle',
      now: new Date()
    });
    expect(await new PgSessionAdmission(b).canExecuteSession(scope, sessionId)).toBe(false);
    const draftB = await new PgSessionAdmission(b).createDraft(
      'tenant',
      'owner',
      60000,
      new Date()
    );
    const draftA = await new PgSessionAdmission(a).createDraft(
      'tenant',
      'owner',
      60000,
      new Date()
    );
    const input = {
      ...scope,
      workspaceId: 'workspace',
      sessionId,
      actor: { type: 'human' as const, id: 'owner' },
      submissionToken: draftB.submissionToken,
      payloadDigest: 'test',
      kind: 'advance' as const,
      content: 'test',
      now: new Date()
    };
    expect(await new PgSessionAdmission(b).accept(input)).toMatchObject({ outcome: 'accepted' });
    expect(await new PgSessionAdmission(b).canExecuteSession(scope, sessionId)).toBe(true);
    expect(
      await new PgSessionAdmission(a).accept({ ...input, submissionToken: draftA.submissionToken })
    ).toMatchObject({ outcome: 'execution_service_conflict' });
  });
  it('one logical service has one process, while distinct services can coexist', async () => {
    const first = await acquireRuntimeAdmission(config, false, () => {}, 'api-a');
    const second = await acquireRuntimeAdmission(config, false, () => {}, 'api-b');
    try {
      await expect(acquireRuntimeAdmission(config, false, () => {}, 'api-a')).rejects.toThrow(
        'runtime_owner_present'
      );
    } finally {
      await first.release();
      await second.release();
    }
  });
  it('an automation remains readable from B but only A can materialize and claim it', async () => {
    let now = new Date('2026-10-06T00:00:00Z');
    const actor = { tenantId: 'tenant', userId: 'owner' };
    const sa = new SqlAutomationStore(postgresEngine(a), { now: () => now }),
      sb = new SqlAutomationStore(postgresEngine(b), { now: () => now });
    const task = await sa.write(actor, {
      name: 'test',
      prompt: 'test',
      agentId: 'test',
      permission: 'request_approval',
      enabled: true,
      schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
    });
    now = new Date('2026-10-06T01:00:00Z');
    expect((await sb.get(actor, task.id)).id).toBe(task.id);
    expect(await sb.materializeDue()).toBe(0);
    expect(await sa.materializeDue()).toBe(1);
    expect(await sb.claim()).toBeNull();
    expect((await sa.claim())?.run.taskId).toBe(task.id);
  });
  it('B can read a shared session but cannot advance its input or mount execution into it', async () => {
    const scope = { tenantId: 'tenant' };
    const sessionId = `session-${randomBytes(5).toString('hex')}`;
    await pgSessionStore(a).createSession({
      sessionId,
      ...scope,
      workspaceId: 'workspace',
      ownerType: 'human',
      ownerId: 'owner',
      title: 'shared',
      now: new Date()
    });
    expect((await pgSessionStore(b).getSession(scope, sessionId))?.title).toBe('shared');
    expect(await new PgSessionAdmission(a).canExecuteSession(scope, sessionId)).toBe(true);
    expect(await new PgSessionAdmission(b).canExecuteSession(scope, sessionId)).toBe(false);
    await a.query(
      `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,kind,content,attachment_version_ids,status,created_at,updated_at)
      VALUES ('owned-input',$1,'tenant',1,'human','owner','advance','{}','[]','queued',now(),now())`,
      [sessionId]
    );
    expect(await new PgSessionAdmission(b).scanSessionsNeedingAdvance(100)).not.toContainEqual({
      sessionId,
      tenantId: 'tenant'
    });
    expect(await new PgSessionAdmission(a).scanSessionsNeedingAdvance(100)).toContainEqual({
      sessionId,
      tenantId: 'tenant'
    });
    expect(
      await new PgSessionAdmission(b).claimNextQueued(
        scope,
        sessionId,
        'foreign',
        'ref',
        new Date()
      )
    ).toBeNull();
    const resourcesA = new SqlSessionResourceStore(postgresEngine(a, { detached: true })),
      resourcesB = new SqlSessionResourceStore(postgresEngine(b, { detached: true }));
    await resourcesA.insertManifest({
      manifestId: 'owned-manifest',
      tenantId: 'tenant',
      sessionId,
      items: [],
      targets: [],
      now: new Date()
    });
    expect(await resourcesB.getManifest(scope, 'owned-manifest')).not.toBeNull();
    expect(await resourcesB.canExecuteManifest(scope, 'owned-manifest')).toBe(false);
    expect(
      await resourcesB.claimTarget({ scope, manifestId: 'owned-manifest', targetId: 'target' })
    ).toBe(false);
    await resourcesA.claimTarget({ scope, manifestId: 'owned-manifest', targetId: 'target' });
    expect(await resourcesB.pendingTargets(100)).toEqual([]);
    expect(await resourcesA.pendingTargets(100)).toContainEqual({
      tenantId: 'tenant',
      manifestId: 'owned-manifest',
      targetId: 'target'
    });
    await expect(
      b.query(
        `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id)
      VALUES ('foreign','tenant','workspace','api-b','foreign','foreign','pending','{}','{}','{}',1,'null','null',now(),now(),$1)`,
        [sessionId]
      )
    ).rejects.toThrow('another service');
  });
  it('workflow claims and bridged writer claims also stay with the accepting service', async () => {
    await a.query(
      "INSERT INTO workflow_executions(id,tenant_id,workflow_id) VALUES ('owned-workflow','tenant','workflow')"
    );
    const runtimeA = new PgWorkflowRuntime({
      pool: a,
      models: new InMemoryModelCatalogStore(),
      runs: new PgRunStore(a),
      workspaceId: 'workspace',
      workerId: 'api-a'
    });
    const runtimeB = new PgWorkflowRuntime({
      pool: b,
      models: new InMemoryModelCatalogStore(),
      runs: new PgRunStore(b),
      workspaceId: 'workspace',
      workerId: 'api-b'
    });
    // Real SQL admission boundary; no model or workflow implementation is called.
    const claim = (runtime: PgWorkflowRuntime) =>
      (runtime as unknown as { claimPending(): Promise<{ id: string }[]> }).claimPending();
    expect(await claim(runtimeB)).toEqual([]);
    expect((await claim(runtimeA)).map((r) => r.id)).toEqual(['owned-workflow']);
    const service = runtime(a, 'api-a');
    const submitted = await service.submit({
      idempotencyKey: 'bridge-boundary',
      prompt: 'test',
      tools: []
    });
    if (submitted.outcome === 'refused') throw Error(submitted.reason);
    const record = {
      tenantId: 'tenant',
      conversationId: 'conversation',
      runId: submitted.run.id,
      runtimeSessionId: 'runtime-session',
      publicationId: 'publication',
      generationId: 'generation',
      createdAt: new Date().toISOString()
    };
    expect(await new PgRunLedgerPort(b).claimWriter(record)).toMatchObject({ claimed: false });
    expect(await new PgRunLedgerPort(b).claimQueuedRun(record)).toMatchObject({ claimed: false });
    expect(await new PgRunLedgerPort(a).claimWriter(record)).toMatchObject({ claimed: true });
  });
  it('B cannot send A messages; missing senders stop exactly at the configured limit', async () => {
    let clock = Date.now();
    const now = () => new Date(clock);
    const store = new SqlOutboundStore(postgresEngine(a, { detached: true }));
    const enqueuer = new OutboundService(store, cipher, { now, maxAttempts: 3 });
    const runId = 'bounded-send';
    await enqueuer.enqueue({
      actor: { tenantId: 'tenant', userId: 'owner' },
      collaborationId: 'session',
      runId,
      provider: 'feishu',
      accountId: 'test',
      providerConversation: 'test',
      kind: 'final_reply',
      text: 'test'
    });
    expect(
      await new SqlOutboundStore(postgresEngine(b, { detached: true })).claimDue(
        now(),
        100,
        new Date(0)
      )
    ).toEqual([]);
    const dispatcher = new OutboundDispatcher(store, cipher, new Map(), { now });
    for (let i = 0; i < 6; i++) {
      await dispatcher.dispatchDue();
      clock += 3600000;
    }
    expect(
      (
        await admin.query(
          'SELECT state,attempt_count FROM channel_outbound_messages WHERE run_id=$1',
          [runId]
        )
      ).rows
    ).toEqual([{ state: 'dead', attempt_count: 3 }]);
  });
  it('an expired external send is not resent and a late receipt cannot overwrite uncertainty', async () => {
    let clock = Date.now();
    const now = () => new Date(clock);
    const store = new SqlOutboundStore(postgresEngine(a, { detached: true }));
    await new OutboundService(store, cipher, { now }).enqueue({
      actor: { tenantId: 'tenant', userId: 'owner' },
      collaborationId: 'session',
      runId: 'slow-send',
      provider: 'feishu',
      accountId: 'test',
      providerConversation: 'test',
      kind: 'final_reply',
      text: 'test'
    });
    const [claim] = await store.claimDue(now(), 100, new Date(0));
    expect(claim?.runId).toBe('slow-send');
    clock += 120001;
    expect(await store.claimDue(now(), 100, new Date(clock - 120000))).toEqual([]);
    await store.markSent(claim!.id, now(), claim!.attemptCount);
    expect(
      (
        await admin.query(
          'SELECT state,last_failure_code FROM channel_outbound_messages WHERE id=$1',
          [claim!.id]
        )
      ).rows
    ).toEqual([{ state: 'dead', last_failure_code: 'delivery_outcome_unknown' }]);
  });
  it('readiness refuses missing current columns or incomplete migration history', async () => {
    expect(await databaseStatus(admin, config.schema)).toBe('ready');
    await admin.query('ALTER TABLE sessions RENAME COLUMN execution_scope TO hidden_scope');
    expect(await databaseStatus(admin, config.schema)).toBe('migration-required');
    await admin.query('ALTER TABLE sessions RENAME COLUMN hidden_scope TO execution_scope');
    await admin.query(
      "UPDATE keeco_schema_migrations SET checksum='invalid' WHERE name='0200_independent_execution.sql'"
    );
    expect(await databaseStatus(admin, config.schema)).toBe('migration-required');
  });
});
