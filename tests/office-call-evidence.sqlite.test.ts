import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { openSqliteSessionResourceStore } from '@keeco/session';
import { SqlOfficeCallEvidenceSource } from '@keeco/execution-plane';

it('pages succeeded office calls by their recorded columns and skips linked ones', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-office-evidence-'));
  const db = await SqliteDatabase.open(join(directory, 'ledger.sqlite'));
  try {
    await SqliteRunStore.open(db);
    await openSqliteSessionResourceStore(db);
    const at = '2026-12-01T00:00:00.000Z';
    for (const [id, session, role] of [
      ['run-1', 'session', 'root'],
      ['run-2', 'other', 'root'],
      ['run-3', 'session', 'child']
    ] as const)
      await db.query(
        `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
         idempotency_digest, status, input, budget, usage, lease_generation, barrier, driver_state,
         binding, session_id, run_role, created_at, updated_at)
         VALUES (?, 'tenant', 'workspace', 'agent', ?, 'digest', 'succeeded', ?, '{}', '{}', 1,
         '{}', '{}', '{"tools":[]}', ?, ?, ?, ?)`,
        [
          id,
          id,
          JSON.stringify({ sessionContext: { sourceInputSeq: 3, answeringInputSeq: 4 } }),
          session,
          role,
          at,
          at
        ]
      );
    const call = (id: string, runId: string, capability: string, operation: string) =>
      db.query(
        `INSERT INTO agent_calls (id, run_id, task_id, kind, status, capability_id,
         capability_version, input, generation, attempt_count, result, created_at, updated_at)
         VALUES (?, ?, 'task', 'tool', 'succeeded', ?, 'v1', ?, 1, 1, '{}', ?, ?)`,
        [id, runId, capability, JSON.stringify({ operation }), at, at]
      );
    await call('call-1', 'run-1', 'office.use', 'create');
    await call('call-2', 'run-1', 'office.use', 'read');
    await call('call-3', 'run-1', 'web.fetch', 'create');
    await call('call-4', 'run-2', 'office.use', 'create');
    await call('call-5', 'run-3', 'office.use', 'create');
    await call('call-6', 'run-1', 'office.use', 'create');
    await db.query(
      `INSERT INTO session_resource_links (id, tenant_id, session_id, relation, resource_id,
       version_ref, source_ref, audience, linked_at)
       VALUES ('link', 'tenant', 'session', 'artifact_delivery', 'document:d', 'v1', 'call:call-6',
       'members', ?)`,
      [at]
    );
    const correlation = (callId: string, receipt: unknown) =>
      db.query(
        `INSERT INTO agent_call_correlations (run_id, call_id, attempt_id, provider_or_tool, kind,
         dispatch_state, intent, intent_recorded_at, receipt, receipt_recorded_at)
         VALUES ('run-1', ?, 'attempt', 'office.create', 'tool', 'completed', ?, ?, ?, ?)`,
        [
          callId,
          JSON.stringify({ executionPin: { capability: 'office.create' }, arguments: {} }),
          at,
          JSON.stringify(receipt),
          at
        ]
      );
    await correlation('native-1', { outcome: 'succeeded', result: { value: {} } });
    await correlation('native-2', { outcome: 'failed' });

    const page = await new SqlOfficeCallEvidenceSource(sqliteEngine(db)).listSucceededCalls(
      { tenantId: 'tenant' },
      'session',
      {
        afterId: '',
        limit: 10,
        capabilityIds: ['office.use', 'office.create'],
        operations: ['create']
      }
    );
    expect(
      page.map((row) => [row.id, row.operation, row.sourceInputSeq, row.answeringInputSeq])
    ).toEqual([
      ['call-1', 'create', 3, 4],
      ['call-2', '', null, null],
      ['native:run-1:native-1', '', null, null]
    ]);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
