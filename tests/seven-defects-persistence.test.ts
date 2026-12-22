import { cordisOfficeMount } from './helpers/cordis-office-mount.js';
import { orgSyncTestSource } from './helpers/org-sync-source.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { Context } from '@keeco/cordis';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type AppConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  IdentityService,
  SqlIdentityStore,
  purgePersonalHostData,
  OrgSyncService,
  type OrgSnapshot
} from '@keeco/identity';
import { GatewaySecurityPolicyService, securityPolicyRefusal } from '@keeco/model-gateway';
import { SqlSkillStore, SkillService, SkillImportService } from '@keeco/skills';
import { createSqlRateWindows } from '@keeco/quota';
import {
  AgentRunService,
  PgRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter
} from '@keeco/agent-runtime';
import { composeExecutionWorker } from '@keeco/execution-plane';
import { InMemoryBlobStore } from '@keeco/artifacts';
import { PersonalSpaceCleanup } from '../apps/api/src/personal-space-cleanup.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('seven defects: durable business behavior', () => {
  let pool: Pool;
  let config: AppConfig;
  const schema = `repair_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  beforeAll(async () => {
    const base = await loadConfig('.local/test-database.yaml');
    if (!base.database) throw new Error('Database required');
    config = { ...base, database: { ...base.database, schema } };
    pool = createPool(config.database!, () => {});
    await migrateTestSchema(pool, schema);
  });
  afterAll(async () => {
    try {
      if (pool) await dropTestSchema(pool, schema);
    } finally {
      await pool?.end();
    }
  });

  it('persists tenant security policy and enforces tools, body limits and DLP', async () => {
    const policies = new GatewaySecurityPolicyService(pool);
    await policies.update('tenant-a', 'admin', {
      allowTools: false,
      dlpEnabled: true,
      dlpRules: [{ name: 'secret', kind: 'contains', pattern: 'secret-canary' }],
      maxBodyBytes: 256
    });
    const policy = await new GatewaySecurityPolicyService(pool).get('tenant-a');
    expect(policy.allowTools).toBe(false);
    expect(securityPolicyRefusal(policy, { body: { tools: [{}] }, mtls: false })).toBe(
      'tools_forbidden'
    );
    expect(securityPolicyRefusal(policy, { body: { message: 'secret-canary' }, mtls: false })).toBe(
      'security_rule_denied'
    );
    expect(securityPolicyRefusal(policy, { body: {}, output: 'secret-canary', mtls: false })).toBe(
      'security_rule_denied'
    );
    expect((await policies.get('tenant-b')).dlpEnabled).toBe(false);
  });

  it('preserves omitted security fields during partial concurrent updates', async () => {
    const policies = new GatewaySecurityPolicyService(pool);
    await policies.update('partial-policy', 'admin', {
      allowTools: false,
      dlpEnabled: true,
      dlpRules: [{ name: 'rule', kind: 'contains', pattern: 'canary' }]
    });
    await Promise.all([
      policies.update('partial-policy', 'admin', { systemPrompt: 'keep rules' }),
      policies.update('partial-policy', 'admin', { maxBodyBytes: 2048 })
    ]);
    expect(await policies.get('partial-policy')).toMatchObject({
      allowTools: false,
      dlpEnabled: true,
      systemPrompt: 'keep rules',
      maxBodyBytes: 2048,
      dlpRules: [{ name: 'rule', kind: 'contains', pattern: 'canary' }]
    });
  });

  it('shares quota windows across independent API/worker clients', async () => {
    const a = createSqlRateWindows(postgresEngine(pool, { detached: true })).forTenant(
      'quota-tenant'
    );
    const b = createSqlRateWindows(postgresEngine(pool, { detached: true })).forTenant(
      'quota-tenant'
    );
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).consume('provider:rpm', 3, 3600000))
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(3);
  });

  it('imports immutable skill instructions and reuses the same revision on retry', async () => {
    const skills = new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })));
    const imports = new SkillImportService(
      skills,
      async () => '# Imported\nUse the source faithfully.'
    );
    const input = { ref: 'https://github.com/example/skills/blob/main/SKILL.md' };
    const first = await imports.import('skill-tenant', 'author', input);
    const repeated = await imports.import('skill-tenant', 'author', input);
    expect(repeated.projectId).toBe(first.projectId);
    expect(repeated.revisionId).toBe(first.revisionId);
    expect(repeated.revisionAction).toBe('skip');
    const stored = await new SkillService(
      new SqlSkillStore(postgresEngine(pool, { detached: true }))
    ).getRevision('skill-tenant', first.revisionId);
    expect((stored.manifest as { instructionTemplate: string }).instructionTemplate).toContain(
      'Use the source faithfully'
    );
    await expect(
      imports.import('skill-tenant', 'author', { ref: 'https://localhost/SKILL.md' })
    ).rejects.toThrow();
  });

  it('applies a preview atomically and removes only sync-owned memberships on replace', async () => {
    await pool.query(
      "INSERT INTO identity_tenants (id,name,status,kind) VALUES ('sync-tenant','Sync','active','organization')"
    );
    let snapshot: OrgSnapshot = {
      externalOrgId: 'corp',
      departments: [{ id: 'dept', name: 'Engineering', parentId: null }],
      users: [{ id: 'external-1', email: 'one@example.test', name: 'One', departmentIds: ['dept'] }]
    };
    const syncSource = await orgSyncTestSource(pool, 'sync-tenant');
    const sync = new OrgSyncService(
      pool,
      async () => syncSource.prove(snapshot),
      syncSource.authority
    );
    const input = {
      tenantId: 'sync-tenant',
      actorId: 'admin',
      provider: 'feishu' as const,
      strategy: 'merge' as const,
      targetTeamId: '',
      idempotencyKey: 'sync-first'
    };
    const preview = await sync.preview(input);
    const applied = await sync.apply({ ...input, snapshotDigest: preview.snapshotDigest });
    expect('summary' in applied && applied.summary).toMatchObject({
      usersCreated: 1,
      departmentsCreated: 1,
      membershipsUpserted: 1
    });
    const repeated = await sync.apply({ ...input, snapshotDigest: preview.snapshotDigest });
    expect('reused' in repeated && repeated.reused).toBe(true);
    expect(
      (await pool.query("SELECT 1 FROM identity_users WHERE tenant_id='sync-tenant'")).rowCount
    ).toBe(1);
    expect((await pool.query('SELECT 1 FROM team_members')).rowCount).toBe(1);
    snapshot.users[0]!.email = 'changed@example.test';
    const changed = { ...input, idempotencyKey: 'sync-email-change' };
    const changedPreview = await sync.preview(changed);
    expect(changedPreview.summary).toMatchObject({ usersCreated: 0, usersUpdated: 1 });
    await sync.apply({ ...changed, snapshotDigest: changedPreview.snapshotDigest });
    expect(
      (await pool.query("SELECT email FROM identity_users WHERE tenant_id='sync-tenant'")).rows
    ).toEqual([{ email: 'changed@example.test' }]);
    await pool.query(
      "INSERT INTO identity_users (id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES ('manual-member','sync-tenant','manual@example.test','Manual','active','[]','!',now(),now())"
    );
    await pool.query(
      "INSERT INTO team_members (team_id,user_id,added_by) SELECT team_id,'manual-member','admin' FROM org_sync_teams WHERE tenant_id='sync-tenant'"
    );
    snapshot = { ...snapshot, users: [] };
    const replace = {
      ...input,
      strategy: 'replace' as const,
      idempotencyKey: 'sync-replace',
      confirmReplace: true
    };
    const replacement = await sync.preview(replace);
    await sync.apply({ ...replace, snapshotDigest: replacement.snapshotDigest });
    expect((await pool.query('SELECT user_id FROM team_members')).rows).toEqual([
      { user_id: 'manual-member' }
    ]);
    await expect(sync.apply({ ...replace, tenantId: 'foreign' })).rejects.toThrow();
  });

  it('purges WebSearch, Document, credentials and artifact metadata; byte failure remains retryable', async () => {
    const identity = new IdentityService({
      store: new SqlIdentityStore(postgresEngine(pool, { detached: true }), {
        purgeHost: purgePersonalHostData
      }),
      tenantId: 'local'
    });
    const accounts = new AccountIdentityService(pool, {
      sessionTtlMs: 3_600_000,
      rememberMeTtlMs: 86_400_000,
      throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 })
    });
    const registered = await accounts.register({
      email: 'purge-regression@example.test',
      password: 'purge-password-123',
      ip: null,
      userAgent: null
    });
    const tenantId = registered.tenantId;
    const id = await accounts.ensureOwnerContext(registered.login.principal.authentication);
    await pool.query(
      `INSERT INTO websearch_audit (id,tenant_id,subject_kind,subject_id,action,resource_id,payload,created_at)
       VALUES ('search-purge',$1,'user',$2,'search','search-purge','{}',now())`,
      [tenantId, id]
    );
    await pool.query(
      "INSERT INTO artifacts (id,tenant_id,name,media_type,status,blob_key,created_by) VALUES ('artifact-purge',$1,'test','text/plain','available','objects/orphan',$2)",
      [tenantId, id]
    );
    await pool.query(
      "INSERT INTO document_revisions (tenant_id,owner_user_id,document_id,version,content,content_digest) VALUES ($1,$2,'doc',1,$3,$4)",
      [tenantId, id, Buffer.from('private'), 'a'.repeat(64)]
    );
    await pool.query('INSERT INTO usage_outbox (event) VALUES ($1)', [
      { tenantId, prompt: 'private' }
    ]);
    const facts = {
      id: 'mcp-purge',
      identity: 'mcp-purge',
      requestDigest: 'digest',
      scope: [tenantId, 'default', 'user', id],
      connectionId: 'conn',
      connectionRevision: '1',
      runId: 'run',
      callId: 'call',
      attemptId: 'attempt',
      generation: 1,
      createdAt: new Date().toISOString()
    };
    await pool.query(
      `INSERT INTO mcp_intents (id,identity,request_digest,facts,scope,state,send_attempts,round,cancel_requested,result,wire_request_ids,updated_at)
       VALUES ($1,$1,$2,$3,$4,'succeeded',1,0,false,$5,'[]',$6)`,
      [
        'mcp-purge',
        'digest',
        facts,
        JSON.stringify(facts.scope),
        JSON.stringify({ private: 'data' }),
        facts.createdAt
      ]
    );
    await pool.query(
      "INSERT INTO artifacts (id,tenant_id,name,media_type,status,blob_key,created_by) VALUES ('artifact-shared-a',$1,'shared','text/plain','available','objects/shared',$2),('artifact-shared-b','unrelated-tenant','shared','text/plain','available','objects/shared','other')",
      [tenantId, id]
    );
    const result = await identity.purgeOwnAccount(id);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.deletion) throw new Error('Expected durable byte cleanup');
    expect(result.deletion.status).toBe('pending_bytes');
    for (const table of ['websearch_audit', 'artifacts', 'document_revisions', 'identity_users'])
      expect(
        (await pool.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1`, [tenantId])).rowCount
      ).toBe(0);
    expect(
      (await pool.query('SELECT 1 FROM mcp_intents WHERE id=$1', ['mcp-purge'])).rowCount
    ).toBe(0);
    expect(
      (await pool.query("SELECT 1 FROM usage_outbox WHERE event->>'tenantId'=$1", [tenantId]))
        .rowCount
    ).toBe(0);
    await expect(
      pool.query('INSERT INTO usage_outbox (event) VALUES ($1)', [{ tenantId, prompt: 'late' }])
    ).rejects.toThrow('deleted');
    const unavailable = new PersonalSpaceCleanup(pool, null, null);
    await expect(unavailable.finish(result.deletion.id)).rejects.toThrow('unavailable');
    expect((await unavailable.status(result.deletion.id))?.status).toBe('pending_bytes');
    await expect(
      pool.query(
        "INSERT INTO artifacts (id,tenant_id,name,media_type,created_by) VALUES ('late',$1,'late','text/plain','late')",
        [tenantId]
      )
    ).rejects.toThrow('deleted');
    expect((await accounts.resolve(registered.login.token))?.authentication.accountId).toBe(
      registered.login.principal.authentication.accountId
    );
    accounts.close();
    const blobs = new InMemoryBlobStore();
    blobs.blobs.set('objects/orphan', Buffer.from('private'));
    blobs.blobs.set('objects/shared', Buffer.from('shared'));
    blobs.staging.set('artifact-purge', Buffer.from('staged'));
    const restarted = new PersonalSpaceCleanup(pool, blobs, null);
    await restarted.runOnce();
    expect((await restarted.status(result.deletion.id))?.status).toBe('completed');
    expect([...blobs.blobs.keys()]).toEqual(['objects/shared']);
    expect(blobs.staging.size).toBe(0);
  });

  it('worker close drains an explicit runOnce and rejects new work after closing', async () => {
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => {
      started = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = await composeExecutionWorker({
      mountOffice: cordisOfficeMount(),
      context: new Context(),
      config,
      trustedLocal: true,
      modelClient: {
        id: 'drain-model',
        generate: async () => {
          started();
          await barrier;
          return { content: 'drained', toolCalls: [] };
        }
      }
    });
    try {
      await worker.service.submit({ idempotencyKey: 'explicit-worker-drain', prompt: 'drain' });
      const pass = worker.runOnce();
      await begun;
      let closed = false;
      const closing = worker.close();
      void closing.then(() => {
        closed = true;
      });
      expect(worker.close()).toBe(closing);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(closed).toBe(false);
      release();
      await pass;
      await closing;
      await expect(worker.runOnce()).rejects.toThrow('closed');
    } finally {
      release();
      await worker.close();
    }
  });

  it('worker leaves unsupported tool intents untouched for a capable executor', async () => {
    const store = new PgRunStore(pool);
    const model = new ScriptedModelAdapter([
      { content: null, toolCalls: [{ id: 'tool-1', name: 'api.only', arguments: '{}' }] }
    ]);
    let called = 0;
    const api = new AgentRunService({
      store,
      scope: { tenantId: 'worker-tenant', workspaceId: 'default' },
      authority: config.runtime.authority,
      workerId: 'api',
      leaseTtlMs: 30000,
      targets: [
        new LocalTrustedTarget(model, [
          {
            id: 'api.only',
            version: '1',
            sideEffect: 'none',
            run: async () => {
              called++;
              return {};
            }
          }
        ])
      ]
    });
    const submitted = await api.submit({
      idempotencyKey: 'mixed-worker-test',
      prompt: 'use tool',
      tools: ['api.only']
    });
    if (submitted.outcome !== 'created') throw new Error('Submit failed');
    await api.dispatchAll(1);
    const worker = await composeExecutionWorker({
      mountOffice: cordisOfficeMount(),
      context: new Context(),
      config,
      trustedLocal: true
    });
    try {
      expect(await worker.runOnce()).toBe(0);
      const calls = await pool.query(
        "SELECT status,attempt_count FROM agent_calls WHERE run_id=$1 AND capability_id='api.only'",
        [submitted.run.id]
      );
      expect(calls.rows).toEqual([{ status: 'intended', attempt_count: 0 }]);
      expect(called).toBe(0);
    } finally {
      await worker.close();
    }
  });
});
