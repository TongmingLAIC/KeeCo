/** Prepared for unified US14 verification. */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { pgSessionStore, type SqlSessionStore } from '@keeco/session';
import { revalidateSessionRun } from '@keeco/agent-runtime';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(): Promise<{ pool: Pool; store: SqlSessionStore; sessionId: string }> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `session_auth_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  const store = pgSessionStore(pool);
  const session = await store.createSession({
    sessionId: 'session-auth',
    tenantId: 'tenant-auth',
    workspaceId: 'workspace-auth',
    title: '授权测试',
    ownerType: 'human',
    ownerId: 'owner',
    now: new Date()
  });
  const input = {
    prompt: '执行任务',
    tools: [],
    principal: {
      tenantId: 'tenant-auth',
      workspaceId: 'workspace-auth',
      subject: { kind: 'user', id: 'owner' },
      source: 'http-session',
      delegatedBy: null
    },
    sessionContext: {
      sessionId: session.id,
      sourceInputSeq: 1,
      policyRevision: 0,
      sections: [],
      digest: 'snapshot'
    }
  };
  await pool.query(
    `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,
    status,input,budget,usage,lease_generation,barrier,driver_state,session_id,run_role,session_stop_epoch,created_at,updated_at)
    VALUES ('run-auth','tenant-auth','workspace-auth','test','key-auth','digest-auth','running',$1::jsonb,
      '{}'::jsonb,'{}'::jsonb,1,'null'::jsonb,'null'::jsonb,$2,'root',0,now(),now())`,
    [JSON.stringify(input), session.id]
  );
  return { pool, store, sessionId: session.id };
}

describePg('Session dispatch authorization shared by both execution paths', () => {
  it('pins exact tool arguments, accepts JSONB key reordering and keeps unknown effects unreplayable', async () => {
    const { pool } = await fixture();
    const ledger = new PgRunLedgerPort(pool);
    const identity = {
      tenantId: 'tenant-auth',
      conversationId: 'conversation-auth',
      runId: 'run-auth',
      runtimeSessionId: 'runtime-auth',
      publicationId: 'publication-auth',
      generationId: 'generation-auth',
      createdAt: new Date().toISOString()
    };
    const claim = await ledger.claimWriter(identity);
    expect(claim.claimed).toBe(true);
    const ownership = { ...identity, writerFence: claim.fence };
    const intent = {
      schemaDigest: 'sha256:tool',
      arguments: { document: 'doc', text: 'original' },
      sideEffect: 'external-unknown' as const
    };
    const dispatch = {
      ownership,
      callId: 'tool:call',
      attemptId: 'tool:attempt',
      providerOrTool: 'write.document',
      kind: 'tool' as const,
      intent
    };
    expect(await ledger.beginDispatch(dispatch)).toMatchObject({ state: 'new' });
    await ledger.recordReceipt(
      { ...dispatch, runId: 'run-auth', writerFence: claim.fence },
      { outcome: 'external-unknown', reason: 'acknowledgement lost' }
    );
    expect(
      await ledger.beginDispatch({
        ...dispatch,
        intent: { ...intent, arguments: { text: 'original', document: 'doc' } }
      })
    ).toMatchObject({ state: 'external-unknown' });
    expect(
      await ledger.beginDispatch({
        ...dispatch,
        intent: { ...intent, arguments: { document: 'doc', text: 'changed' } }
      })
    ).toMatchObject({ state: 'refused', reason: 'dispatch_identity_conflict' });
    await expect(
      ledger.recordReceipt(
        { ...dispatch, runId: 'run-auth', writerFence: claim.fence },
        { outcome: 'succeeded', result: { substituted: true } }
      )
    ).rejects.toThrow();
    expect((await ledger.loadCorrelations('run-auth'))[0]).toMatchObject({
      intent,
      dispatchState: 'external-unknown',
      receipt: { outcome: 'external-unknown' }
    });
  });

  it('stops a revoked creator even when another owner and the model binding remain valid', async () => {
    const { pool, store, sessionId } = await fixture();
    expect(await revalidateSessionRun(pool, 'run-auth')).toEqual({ ok: true });
    await store.addMembership({
      sessionId,
      tenantId: 'tenant-auth',
      principalType: 'human',
      principalId: 'other',
      role: 'owner',
      historyGrant: true,
      now: new Date()
    });
    await store.removeMembership(
      { tenantId: 'tenant-auth' },
      sessionId,
      'human',
      'owner',
      new Date()
    );
    expect(await revalidateSessionRun(pool, 'run-auth')).toMatchObject({
      ok: false,
      reason: 'session_authorization_revoked'
    });
  });

  it('refuses narrowing the history used by a live run and an older stop epoch', async () => {
    const { pool, store, sessionId } = await fixture();
    // Narrowing an active member's grant goes through remove + re-add — the
    // store never silently rewrites an active membership. A second owner
    // keeps the removal legal, and the narrowed re-grant (history from input
    // 2) no longer covers the live run's sealed sourceInputSeq 1.
    await store.addMembership({
      sessionId,
      tenantId: 'tenant-auth',
      principalType: 'human',
      principalId: 'other',
      role: 'owner',
      historyGrant: true,
      now: new Date()
    });
    await store.removeMembership(
      { tenantId: 'tenant-auth' },
      sessionId,
      'human',
      'owner',
      new Date()
    );
    await store.addMembership({
      sessionId,
      tenantId: 'tenant-auth',
      principalType: 'human',
      principalId: 'owner',
      role: 'owner',
      historyGrant: false,
      historyFromInputSeq: 2,
      now: new Date()
    });
    expect(await revalidateSessionRun(pool, 'run-auth')).toMatchObject({ ok: false });
    await store.removeMembership(
      { tenantId: 'tenant-auth' },
      sessionId,
      'human',
      'owner',
      new Date()
    );
    await store.addMembership({
      sessionId,
      tenantId: 'tenant-auth',
      principalType: 'human',
      principalId: 'owner',
      role: 'owner',
      historyGrant: true,
      now: new Date()
    });
    await store.bumpStopEpoch({ tenantId: 'tenant-auth' }, sessionId, 0, new Date(), true);
    expect(await revalidateSessionRun(pool, 'run-auth')).toMatchObject({ ok: false });
  });

  it('fails closed for a bound run without provenance but keeps non-Session lanes intact', async () => {
    const { pool } = await fixture();
    await pool.query("UPDATE agent_runs SET input='{}'::jsonb WHERE id='run-auth'");
    expect(await revalidateSessionRun(pool, 'run-auth')).toMatchObject({
      ok: false,
      reason: 'session_authorization_missing'
    });
    await pool.query("UPDATE agent_runs SET session_id=NULL WHERE id='run-auth'");
    expect(await revalidateSessionRun(pool, 'run-auth')).toEqual({ ok: true });
  });
});
