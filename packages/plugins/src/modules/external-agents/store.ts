import type {
  ExternalAgentStore,
  ExternalCall,
  ExternalCallState
} from '../../libraries/external-protocol.js';
export type {
  ExternalAgentStore,
  StoredExternalActivity,
  ExternalCall,
  ExternalCallState
} from '../../libraries/external-protocol.js';
import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import type { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import { isRegisteredAgent, type ExternalAgentActivity } from '@keeco/contracts';

export async function openExternalAgentStore(db: SqliteDatabase): Promise<ExternalAgentStore> {
  const version = Number(
    (
      await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
        'external-agent-connections'
      ])
    ).rows[0]?.version ?? 0
  );
  if (version < 2)
    await db.migrate('external-agent-connections', 1, [
      {
        sql: `CREATE TABLE external_agent_calls (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, session_id TEXT NOT NULL,
      run_id TEXT NOT NULL, call_id TEXT NOT NULL, digest TEXT NOT NULL,
      state TEXT NOT NULL, thread_id TEXT, turn_id TEXT, output TEXT,
      UNIQUE(run_id,call_id))`
      },
      {
        sql: `CREATE TABLE external_agent_threads (
      account_id TEXT NOT NULL, session_id TEXT NOT NULL, binding TEXT NOT NULL,
      thread_id TEXT NOT NULL, PRIMARY KEY(account_id,session_id,binding))`
      }
    ]);
  if (version < 3)
    await db.migrate('external-agent-connections', 2, [
      { sql: "ALTER TABLE external_agent_calls ADD COLUMN binding TEXT NOT NULL DEFAULT ''" }
    ]);
  if (version < 4)
    await db.migrate('external-agent-connections', 3, [
      { sql: "ALTER TABLE external_agent_calls ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex'" }
    ]);
  await db.migrate('external-agent-connections', 4, [
    {
      sql: `CREATE TABLE external_agent_activities (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL,
    external_call_id TEXT, thread_ref TEXT NOT NULL, turn_ref TEXT NOT NULL,
    item_ref TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL,
    value TEXT NOT NULL, UNIQUE(provider,session_id,thread_ref,turn_ref,item_ref))`
    },
    {
      sql: 'CREATE INDEX external_agent_activities_session ON external_agent_activities(provider,session_id)'
    }
  ]);
  await migrateLocalOwnerTables(db, 'external_execution', [
    { table: 'external_agent_calls', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
    { table: 'external_agent_threads', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  // A restarted host has no observation of the peer's still-running work.
  await db.query(
    `UPDATE external_agent_activities SET value=json_set(value,'$.status','unknown'), revision=revision+1
    WHERE json_extract(value,'$.status')='running'`,
    []
  );
  // No automatic retry after a host restart, including the send/ack crash window.
  await db.query(
    "UPDATE external_agent_calls SET state='unknown' WHERE state IN ('prepared','dispatched')",
    []
  );
  const decode = (row: Record<string, unknown>): ExternalCall => ({
    id: String(row.id),
    ownerId: String(row.owner_id),
    sessionId: String(row.session_id),
    runId: String(row.run_id),
    callId: String(row.call_id),
    digest: String(row.digest),
    binding: String(row.binding),
    state: row.state as ExternalCallState,
    threadId: row.thread_id === null ? null : String(row.thread_id),
    turnId: row.turn_id === null ? null : String(row.turn_id),
    output: row.output === null ? null : String(row.output)
  });
  const scope = (
    provider: import('@keeco/contracts').ExternalAgentSelection
  ): ExternalAgentStore => ({
    forProvider: scope,
    async saveActivity(sessionId, externalCallId, value) {
      return db.coordinate(`external-activity:${provider}:${sessionId}`, async () => {
        const params = [provider, sessionId, value.threadId, value.turnId, value.itemRef];
        const prior = (
          await db.query(
            'SELECT * FROM external_agent_activities WHERE provider=? AND session_id=? AND thread_ref=? AND turn_ref=? AND item_ref=?',
            params
          )
        ).rows[0];
        if (prior) {
          const saved = JSON.parse(String(prior.value)) as ExternalAgentActivity;
          // A live owner wins over catalog imports, and late starts cannot reopen
          // terminal items. Unknown observations remain recoverable by a snapshot.
          if (
            (externalCallId === null && prior.external_call_id !== null) ||
            (['succeeded', 'failed', 'canceled'].includes(saved.status) &&
              ['running', 'unknown'].includes(value.status))
          )
            value = saved;
        }
        const encoded = JSON.stringify(value);
        const id = prior ? String(prior.id) : newEntityId();
        const revision = prior ? Number(prior.revision) + (prior.value === encoded ? 0 : 1) : 1;
        const createdAt = prior ? String(prior.created_at) : new Date().toISOString();
        if (!prior)
          await db.query('INSERT INTO external_agent_activities VALUES(?,?,?,?,?,?,?,?,?,?)', [
            id,
            provider,
            sessionId,
            externalCallId,
            value.threadId,
            value.turnId,
            value.itemRef,
            revision,
            createdAt,
            encoded
          ]);
        else if (prior.value !== encoded)
          await db.query('UPDATE external_agent_activities SET value=?,revision=? WHERE id=?', [
            encoded,
            revision,
            id
          ]);
        return {
          ...(!isRegisteredAgent(provider) ? { provider } : {}),
          id,
          sessionId,
          externalCallId: prior ? (prior.external_call_id as string | null) : externalCallId,
          revision,
          createdAt,
          value
        };
      });
    },
    async activities(sessionId) {
      return (
        await db.query(
          `SELECT a.*, c.run_id FROM external_agent_activities a LEFT JOIN external_agent_calls c
        ON c.id=a.external_call_id AND c.provider=a.provider AND c.session_id=a.session_id
        WHERE a.provider=? AND a.session_id=? ORDER BY a.created_at,a.id`,
          [provider, sessionId]
        )
      ).rows.map((row) => ({
        ...(!isRegisteredAgent(provider) ? { provider } : {}),
        id: String(row.id),
        sessionId,
        externalCallId: row.external_call_id as string | null,
        ...(typeof row.run_id === 'string' ? { runId: row.run_id } : {}),
        revision: Number(row.revision),
        createdAt: String(row.created_at),
        value: JSON.parse(String(row.value)) as ExternalAgentActivity
      }));
    },
    coordinate: (key, work) => db.coordinate(`external-agent:${provider}:${key}`, work),
    async ownedTurns(sessionId, threadId) {
      return (
        await db.query(
          'SELECT DISTINCT turn_id FROM external_agent_calls WHERE provider=? AND session_id=? AND thread_id=? AND turn_id IS NOT NULL',
          [provider, sessionId, threadId]
        )
      ).rows.map((row) => String(row.turn_id));
    },
    async forRun(runId) {
      return (
        await db.query('SELECT * FROM external_agent_calls WHERE run_id=? AND provider=?', [
          runId,
          provider
        ])
      ).rows.map(decode);
    },
    async find(runId, callId) {
      const row = (
        await db.query(
          'SELECT * FROM external_agent_calls WHERE run_id=? AND call_id=? AND provider=?',
          [runId, callId, provider]
        )
      ).rows[0];
      return row ? decode(row) : null;
    },
    async uncertain(ownerId, sessionId) {
      return (
        await db.query(
          "SELECT * FROM external_agent_calls WHERE owner_id=? AND session_id=? AND provider=? AND state IN ('prepared','dispatched','unknown')",
          [ownerId, sessionId, provider]
        )
      ).rows.map(decode);
    },
    async insert(c) {
      await db.query('INSERT INTO external_agent_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', [
        c.id,
        c.ownerId,
        c.sessionId,
        c.runId,
        c.callId,
        c.digest,
        c.state,
        c.threadId,
        c.turnId,
        c.output,
        c.binding,
        provider
      ]);
    },
    async update(id, change) {
      const fields = {
        state: 'state',
        threadId: 'thread_id',
        turnId: 'turn_id',
        output: 'output'
      } as const;
      const entries = Object.entries(fields).filter(([key]) => key in change);
      if (!entries.length) return;
      await db.query(
        `UPDATE external_agent_calls SET ${entries.map(([, column]) => `${column}=?`).join(',')} WHERE id=? AND provider=?`,
        [...entries.map(([key]) => change[key as keyof typeof fields] ?? null), id, provider]
      );
    },
    async thread(ownerId, sessionId, binding) {
      const row = (
        await db.query(
          'SELECT thread_id FROM external_agent_threads WHERE owner_id=? AND session_id=? AND binding=?',
          [ownerId, sessionId, provider === 'codex' ? binding : `${provider}:${binding}`]
        )
      ).rows[0];
      return row ? String(row.thread_id) : null;
    },
    async bindThread(ownerId, sessionId, binding, threadId) {
      await db.query(
        'INSERT INTO external_agent_threads VALUES(?,?,?,?) ON CONFLICT(owner_id,session_id,binding) DO UPDATE SET thread_id=excluded.thread_id',
        [ownerId, sessionId, provider === 'codex' ? binding : `${provider}:${binding}`, threadId]
      );
    }
  });
  return scope('codex');
}
