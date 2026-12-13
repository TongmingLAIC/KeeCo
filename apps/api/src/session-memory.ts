import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { PeerSessionBinding } from '@keeco/connections';
import { newEntityId } from '@keeco/ids';
import {
  defineTable,
  postgresEngine,
  sqliteEngine,
  type EngineValue,
  type SqliteDatabase,
  type StorageEngine
} from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { z } from 'zod';

type Actor = { tenantId: string; userId: string };
export interface SessionMemoryStore {
  read(actor: Actor, sessionId: string): Promise<Record<string, unknown> | null>;
  write(
    actor: Actor,
    sessionId: string,
    input: { text: string; expectedRevision: number },
    peerAccess?: PeerSessionBinding
  ): Promise<Record<string, unknown> | null>;
}

export const sessionMemoryTable = defineTable({
  name: 'session_memory',
  columns: {
    session_id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    text: { type: 'text' },
    revision: { type: 'integer' },
    updated_at: { type: 'timestamp', nullable: true }
  }
});

const member = (roles: string) =>
  `EXISTS(SELECT 1 FROM session_memberships m WHERE m.session_id=s.id AND m.tenant_id=s.tenant_id
    AND m.principal_type='human' AND m.principal_id=? AND m.status='active'
    AND (m.history_grant OR m.role='owner')${roles})`;

/** A session without a stored row has the initial memory. */
const memoryOf = (row: Record<string, EngineValue>) => ({
  text: row['text'] === null ? '' : String(row['text']),
  revision: row['revision'] === null ? 1 : Number(row['revision']),
  ...(row['updated_at'] === null ? {} : { updatedAt: String(row['updated_at']) })
});

export class SqlSessionMemoryStore implements SessionMemoryStore {
  constructor(private readonly engine: StorageEngine) {}
  async read(actor: Actor, sessionId: string) {
    const row = (
      await this.engine.query(
        `SELECT n.text,n.revision,n.updated_at FROM sessions s
         LEFT JOIN session_memory n ON n.session_id=s.id AND n.tenant_id=s.tenant_id
         WHERE s.id=? AND s.tenant_id=? AND ${member('')}`,
        [sessionId, actor.tenantId, actor.userId]
      )
    ).rows[0];
    return row ? memoryOf(row) : null;
  }
  async write(
    actor: Actor,
    sessionId: string,
    input: { text: string; expectedRevision: number },
    peerAccess?: PeerSessionBinding
  ) {
    const now = new Date().toISOString();
    return this.engine.transact(async (tx) => {
      // Every memory writer, including PostgreSQL writers of sessions.memory,
      // writes the session row first, so the revision read below holds until
      // commit. The write also passes the session authority fence.
      const held = await tx.query(
        'UPDATE sessions SET next_event_seq=next_event_seq WHERE id=? AND tenant_id=?',
        [sessionId, actor.tenantId]
      );
      if (held.changes !== 1) return null;
      const row = (
        await tx.query(
          `SELECT s.next_event_seq,n.revision FROM sessions s
           LEFT JOIN session_memory n ON n.session_id=s.id AND n.tenant_id=s.tenant_id
           WHERE s.id=? AND s.tenant_id=? AND s.lifecycle='open'
           AND ${member(" AND m.role IN ('owner','editor')")}`,
          [sessionId, actor.tenantId, actor.userId]
        )
      ).rows[0];
      if (
        !row ||
        (row['revision'] === null ? 1 : Number(row['revision'])) !== input.expectedRevision
      )
        return null;
      const seq = Number(row['next_event_seq']);
      const memory = { text: input.text, revision: input.expectedRevision + 1, updatedAt: now };
      await tx.transaction([
        {
          sql: 'UPDATE sessions SET next_event_seq=next_event_seq+1,updated_at=? WHERE id=? AND tenant_id=? AND next_event_seq=?',
          params: [now, sessionId, actor.tenantId, seq],
          expectRows: 1
        },
        {
          sql: `INSERT INTO session_memory(session_id,tenant_id,text,revision,updated_at) VALUES(?,?,?,?,?)
            ON CONFLICT(session_id) DO UPDATE SET text=excluded.text,revision=excluded.revision,updated_at=excluded.updated_at
            WHERE session_memory.tenant_id=excluded.tenant_id AND session_memory.revision=?`,
          params: [
            sessionId,
            actor.tenantId,
            memory.text,
            memory.revision,
            now,
            input.expectedRevision
          ],
          expectRows: 1
        },
        {
          // Recorded events also carry `memory:<id>:<n>` keys; this form never equals one.
          sql: `INSERT INTO session_events(session_id,seq,event_id,source_kind,source_id,source_event_id,actor_type,actor_id,type,payload,occurred_at)
            VALUES(?,?,?,'session',?,?,'human',?,'session.memory.updated',?,?)`,
          params: [
            sessionId,
            seq,
            newEntityId(),
            sessionId,
            `memory:${sessionId}:revision:${memory.revision}`,
            actor.userId,
            JSON.stringify({ revision: memory.revision, peerAccess }),
            now
          ],
          expectRows: 1
        }
      ]);
      return memory;
    });
  }
}

/** A SQLite host creates the session memory schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteSessionMemoryStore(db: SqliteDatabase) {
  await applyDomainMigrations(db, 'session-memory', [
    {
      version: 1,
      statements: [
        {
          sql: 'CREATE TABLE session_memory(session_id TEXT PRIMARY KEY REFERENCES sessions(id),tenant_id TEXT NOT NULL,memory TEXT NOT NULL)'
        }
      ]
    },
    {
      version: 2,
      statements: [
        { sql: "ALTER TABLE session_memory ADD COLUMN text TEXT NOT NULL DEFAULT ''" },
        { sql: 'ALTER TABLE session_memory ADD COLUMN revision INTEGER NOT NULL DEFAULT 1' },
        { sql: 'ALTER TABLE session_memory ADD COLUMN updated_at TEXT' },
        {
          sql: `UPDATE session_memory SET text=COALESCE(json_extract(memory,'$.text'),''),
            revision=COALESCE(json_extract(memory,'$.revision'),1),updated_at=json_extract(memory,'$.updatedAt')`
        },
        { sql: 'ALTER TABLE session_memory DROP COLUMN memory' }
      ]
    }
  ]);
  return new SqlSessionMemoryStore(sqliteEngine(db));
}

/** Task notes use the same routes, access contract, CAS and durable event on every host. */
export function registerSessionMemoryPortRoutes(
  app: FastifyInstance,
  options: {
    store: SessionMemoryStore;
    resolveActor(request: FastifyRequest): Actor | null;
  }
) {
  app.get('/api/v1/sessions/:sessionId/memory', async (request, reply) => {
    const actor = options.resolveActor(request);
    if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
    const { sessionId } = request.params as { sessionId: string };
    const memory = await options.store.read(actor, sessionId);
    return memory
      ? { sessionId, ...memory }
      : reply.code(404).send({ error: { code: 'session_not_found' } });
  });
  app.post('/api/v1/sessions/:sessionId/memory', { bodyLimit: 1 << 20 }, async (request, reply) => {
    const actor = options.resolveActor(request);
    if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
    const input = z
      .strictObject({ text: z.string().max(131072), expectedRevision: z.number().int().positive() })
      .safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: { code: 'session_memory_invalid' } });
    const { sessionId } = request.params as { sessionId: string };
    const memory = await options.store.write(actor, sessionId, input.data);
    return memory
      ? { sessionId, ...memory }
      : reply.code(409).send({ error: { code: 'session_memory_conflict' } });
  });
}
export function registerSessionMemoryRoutes(app: FastifyInstance, pool: Pool) {
  registerSessionMemoryPortRoutes(app, {
    store: new SqlSessionMemoryStore(postgresEngine(pool, { detached: true })),
    resolveActor: (request) => {
      const user = request.sessionPrincipal?.user;
      return user ? { tenantId: user.tenantId, userId: user.id } : null;
    }
  });
}
