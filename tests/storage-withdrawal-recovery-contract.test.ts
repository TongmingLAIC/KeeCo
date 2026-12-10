import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { migrate, postgresEngine, SqliteDatabase } from '@keeco/storage';
import { openSqliteCoreMemory } from '@keeco/plugins/memory';
import { enableMemoryHighlightRetention, openSqliteHighlights } from '@keeco/highlights';
import {
  SqlSessionResourceStore,
  openSqliteSessionResourceStore,
  openSqliteProjects,
  SessionItemProjection,
  SessionDelivery,
  type SessionDeliveryStore,
  type SessionProjectionStore,
  type SessionStore,
  openSqliteSessionStore,
  pgSessionStore
} from '@keeco/session';
import { memoryWithdrawalRule } from '../packages/highlights/src/retention.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';

const pgConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';

for (const engine of ['sqlite', 'pg'] as const) {
  describe.skipIf(engine === 'pg' && !existsSync(pgConfig))(
    `source withdrawal and delivery recovery (${engine})`,
    () => {
      const cleanup: Array<() => Promise<unknown>> = [];
      let sessions: SessionStore & SessionProjectionStore, deliveries: SessionDeliveryStore;
      let tenantId = newEntityId(),
        userId = newEntityId();
      const sessionId = newEntityId();
      type Query = (
        sqlite: string,
        pg: string,
        args?: Array<string | number | null>
      ) => Promise<Record<string, unknown>[]>;
      let query: Query;
      let rollbackWithdrawal: (sourceId: string) => Promise<void>;

      beforeAll(async () => {
        if (engine === 'pg') {
          const config = await loadConfig(pgConfig);
          const pool = await openMigratedTestPool(config.database!, cleanup);
          const policy = await pool.query(
            "SELECT prosrc FROM pg_proc WHERE oid='highlight_withdraws_memory(text,text,boolean)'::regprocedure"
          );
          expect(policy.rows[0]?.prosrc).toContain(memoryWithdrawalRule);
          sessions = pgSessionStore(pool);
          deliveries = new SqlSessionResourceStore(postgresEngine(pool, { detached: true }));
          rollbackWithdrawal = async (id) => {
            const client = await pool.connect();
            try {
              await client.query('BEGIN');
              await client.query(
                'UPDATE memory_records SET body=NULL,enabled=false,deleted=true WHERE id=$1',
                [id]
              );
            } finally {
              try {
                await client.query('ROLLBACK');
              } finally {
                client.release();
              }
            }
          };
          query = async (_sqlite, sql, args = []) => (await pool.query(sql, args)).rows;
        } else {
          const dir = await mkdtemp(join(tmpdir(), 'keeco-withdrawal-recovery-'));
          cleanup.push(() => rm(dir, { recursive: true, force: true }));
          const db = await SqliteDatabase.open(join(dir, 'fixture.sqlite'));
          cleanup.push(() => db.close());
          const owner = await ensureTestLocalOwner(db);
          tenantId = owner.tenantId;
          userId = owner.userId;
          const store = await openSqliteSessionStore(db);
          sessions = store;
          deliveries = await openSqliteSessionResourceStore(db);
          await openSqliteProjects(db);
          await openSqliteHighlights(db);
          await openSqliteCoreMemory(db, async () => []);
          await enableMemoryHighlightRetention(db);
          rollbackWithdrawal = async (id) => {
            await expect(
              db.transaction([
                {
                  sql: 'UPDATE memory_records SET body=NULL,enabled=0,deleted=1 WHERE id=?',
                  params: [id],
                  expectRows: 1
                },
                { sql: 'SELECT 1 WHERE 0', expectRows: 1 }
              ])
            ).rejects.toThrow('sqlite_compare_and_swap_failed');
          };
          query = async (sql, _pg, args = []) => (await db.query(sql, args)).rows;
        }
        await sessions.createSession({
          tenantId,
          sessionId,
          workspaceId: 'default',
          ownerType: 'human',
          ownerId: userId,
          title: 'contract',
          now: new Date()
        });
      }, 120000);
      afterAll(async () => {
        for (const close of cleanup.reverse()) await close();
      }, 120000);

      async function favorite(
        kind: 'memory_record' | 'session_item',
        sourceId: string,
        text: string,
        evidenceIds: string[] = []
      ) {
        const id = newEntityId();
        const source = { kind, id: sourceId, available: true, locator: { quote: text } };
        const occurrence = { revision: 1, nested: { summary: text } };
        const facts = {
          id,
          eventKey: id,
          source,
          scope: { kind: 'session', id: sessionId },
          revision: 1,
          title: text,
          note: text,
          reason: text,
          excerpt: text,
          occurrence,
          evidence: evidenceIds.map((itemId) => ({ itemId, text }))
        };
        if (engine === 'sqlite') {
          await query(
            `INSERT INTO highlights(id,tenant_id,scope_kind,scope_id,type,actor_kind,actor_id,title,note,reason,excerpt,source_kind,source_id,source_locator,source_event_key,occurrence,created_at,updated_at)
            VALUES(?1,?2,'session',?3,'quote','human',?4,?5,?5,?5,?5,?6,?7,?8,?1,?9,'1970-01-01T00:00:00.000Z','1970-01-01T00:00:00.000Z')`,
            '',
            [
              id,
              tenantId,
              sessionId,
              userId,
              text,
              kind,
              sourceId,
              JSON.stringify(source.locator),
              JSON.stringify(occurrence)
            ]
          );
          for (const itemId of evidenceIds)
            await query('INSERT INTO highlight_evidence_items VALUES(?,?)', '', [id, itemId]);
          await query('INSERT INTO host_highlight_facts_backup(id,facts) VALUES(?,?)', '', [
            id,
            JSON.stringify(facts)
          ]);
        } else {
          await query(
            '',
            `INSERT INTO highlights(id,tenant_id,scope_kind,scope_id,type,actor_kind,actor_id,title,note,reason,excerpt,source_kind,source_id,source_locator,source_event_key,occurrence)
          VALUES($1,$2,'session',$3,'quote','human',$4,$5,$5,$5,$5,$6,$7,$8,$1,$9)`,
            [
              id,
              tenantId,
              sessionId,
              userId,
              text,
              kind,
              sourceId,
              JSON.stringify(source.locator),
              JSON.stringify(occurrence)
            ]
          );
          for (const itemId of evidenceIds)
            await query('', 'INSERT INTO highlight_evidence_items VALUES($1,$2)', [id, itemId]);
          await query(
            '',
            "INSERT INTO highlight_ops(id,highlight_id,op,actor_kind,actor_id,detail) VALUES($1,$2,'edit','human',$3,$4)",
            [newEntityId(), id, userId, JSON.stringify({ legacyNote: text })]
          );
        }
        return id;
      }

      async function copies(id: string) {
        const rows = await query(
          `SELECT json_object('title',title,'note',note,'reason',reason,'excerpt',excerpt,'locator',source_locator,'occurrence',occurrence) AS data
          FROM highlights WHERE id=?1 UNION ALL SELECT facts FROM host_highlight_facts_backup WHERE id=?1`,
          'SELECT to_jsonb(h)::text AS data FROM highlights h WHERE id=$1 UNION ALL SELECT detail::text FROM highlight_ops WHERE highlight_id=$1',
          [id]
        );
        expect(rows).toHaveLength(2);
        return rows.map((row) => String(row.data));
      }

      it.each(['replace', 'forget', 'delete'] as const)(
        'removes derived memory content on %s, preserving unrelated records',
        async (action) => {
          const id = newEntityId(),
            text = 'original-' + id;
          const save = async (revision: number, body: string | null, deleted = false) => {
            if (engine === 'sqlite') {
              await query(
                `INSERT INTO memory_records(id,scope_kind,scope_id,title,body,revision,enabled,private,deleted,created_at,updated_at)
                VALUES(?1,'global',?1,'memory',?3,?2,NOT ?4,0,?4,'1970-01-01T00:00:00.000Z','1970-01-01T00:00:00.000Z')
                ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,body=excluded.body,deleted=excluded.deleted,enabled=excluded.enabled`,
                '',
                [id, revision, body, Number(deleted)]
              );
            } else {
              await query(
                '',
                `INSERT INTO memory_records(id,scope_kind,scope_id,title,revision,body,deleted,enabled) VALUES($1,'global',$1,'memory',$2,$3,$4::int=1,$4::int=0)
            ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,body=excluded.body,deleted=excluded.deleted,enabled=excluded.enabled`,
                [id, revision, body, Number(deleted)]
              );
            }
          };
          await save(1, text);
          const mark = await favorite('memory_record', id, text),
            control = await favorite('memory_record', newEntityId(), text);
          const before = await copies(mark);
          await rollbackWithdrawal(id);
          expect(await copies(mark)).toEqual(before);
          await save(2, text + ' appended');
          expect((await copies(mark))[0]).toContain(text);
          if (action === 'delete')
            await query(
              'DELETE FROM memory_records WHERE id=?',
              'DELETE FROM memory_records WHERE id=$1',
              [id]
            );
          else await save(3, action === 'forget' ? null : 'replacement', action === 'forget');
          for (const data of await copies(mark)) expect(data).not.toContain(text);
          expect((await copies(control))[0]).toContain(text);
          if (action !== 'delete') {
            await save(4, text);
            for (const data of await copies(mark)) expect(data).not.toContain(text);
          }
        }
      );

      it('withdraws the stored highlight and retained copies on session item deletion', async () => {
        const itemId = newEntityId(),
          text = 'item-' + itemId;
        await query(
          "INSERT INTO session_items(id,session_id,tenant_id,kind,payload,updated_at) VALUES(?,?,?,'user_message',?,'1970-01-01T00:00:00.000Z')",
          "INSERT INTO session_items(id,session_id,tenant_id,kind,payload,through_seq) VALUES($1,$2,$3,'user_message',$4,1)",
          [itemId, sessionId, tenantId, JSON.stringify({ text })]
        );
        const otherId = newEntityId();
        await query(
          "INSERT INTO session_items(id,session_id,tenant_id,kind,payload,updated_at) VALUES(?,?,?,'user_message',?,'1970-01-01T00:00:00.000Z')",
          "INSERT INTO session_items(id,session_id,tenant_id,kind,payload,through_seq) VALUES($1,$2,$3,'user_message',$4,2)",
          [otherId, sessionId, tenantId, JSON.stringify({ text: 'unrelated' })]
        );
        const mark = await favorite('session_item', itemId, text);
        const indirect = await favorite('session_item', otherId, text, [itemId]);
        await query(
          'DELETE FROM session_items WHERE id=?',
          'DELETE FROM session_items WHERE id=$1',
          [itemId]
        );
        for (const data of await copies(mark)) expect(data).not.toContain(text);
        for (const data of await copies(indirect)) expect(data).not.toContain(text);
      });

      it('rebuilds the timeline without withdrawing surviving favorites, and scrubs real orphans', async () => {
        const item = newEntityId(),
          event = newEntityId(),
          text = 'retained-' + item,
          scope = { tenantId };
        const projection = new SessionItemProjection({ store: sessions });
        await sessions.appendEvents(scope, sessionId, [
          {
            eventId: event,
            type: 'history.user_message',
            source: { kind: 'session', id: sessionId, eventId: event },
            actor: { type: 'human', id: userId },
            itemId: item,
            payload: { text },
            occurredAt: new Date()
          }
        ]);
        await projection.advance(scope, sessionId);
        const mark = await favorite('session_item', item, text);
        const before = await copies(mark);
        const orphan = newEntityId(),
          removed = 'orphan-' + orphan;
        await sessions.foldItemEvent(scope, sessionId, {
          itemId: orphan,
          kind: 'user_message',
          parentItemId: null,
          audience: 'members',
          throughSeq: 0,
          payload: { text: removed },
          now: new Date()
        });
        const stale = await favorite('session_item', orphan, removed);
        await projection.rebuild(scope, sessionId);
        await projection.rebuild(scope, sessionId);
        expect(await copies(mark)).toEqual(before);
        expect(await sessions.listItems(scope, sessionId, { itemIds: [item] })).toMatchObject([
          { payload: { text } }
        ]);
        expect(await sessions.listItems(scope, sessionId, { itemIds: [orphan] })).toEqual([]);
        for (const data of await copies(stale)) expect(data).not.toContain(removed);
      });

      it('reconciles a concurrent append before publishing the rebuilt timeline', async () => {
        const scope = { tenantId },
          item = newEntityId(),
          event = newEntityId();
        const publish = sessions.reconcileItemProjection.bind(sessions);
        const hook = vi
          .spyOn(sessions, 'reconcileItemProjection')
          .mockImplementationOnce(async (owner, id, snapshot) => {
            await sessions.appendEvents(scope, sessionId, [
              {
                eventId: event,
                type: 'history.user_message',
                source: { kind: 'session', id: sessionId, eventId: event },
                actor: { type: 'human', id: userId },
                itemId: item,
                payload: { text: 'arrived during replay' },
                occurredAt: new Date()
              }
            ]);
            const applied = await publish(owner, id, snapshot);
            expect(applied).toBe(false);
            return applied;
          });
        try {
          const projection = new SessionItemProjection({ store: sessions });
          const result = await projection.rebuild(scope, sessionId);
          expect(result.throughSeq).toBe(await sessions.eventHead(scope, sessionId));
          expect(hook).toHaveBeenCalledTimes(2);
          expect(await sessions.listItems(scope, sessionId, { itemIds: [item] })).toMatchObject([
            { payload: { text: 'arrived during replay' } }
          ]);
        } finally {
          hook.mockRestore();
        }
      });

      const target = {
        targetId: 'mail',
        kind: 'email' as const,
        destination: 'test@example.invalid'
      };
      function recovery(replaySafe = true) {
        const deliver = vi.fn(async () => ({ outcome: 'succeeded' as const }));
        const service = new SessionDelivery({
          store: sessions,
          deliveries,
          channels: new Map([['email', { replaySafe, deliver }]]),
          authority: {
            describe: async () => null,
            read: async () => {
              throw Error('no attachments');
            }
          }
        });
        return { service, deliver };
      }
      async function claimed() {
        const manifestId = newEntityId(),
          scope = { tenantId };
        await deliveries.insertManifest({
          tenantId,
          sessionId,
          manifestId,
          items: [],
          targets: [target],
          now: new Date()
        });
        await deliveries.setApproval({
          scope,
          manifestId,
          approvedBy: `human:${userId}`,
          now: new Date()
        });
        expect(await deliveries.claimTarget({ scope, manifestId, targetId: target.targetId })).toBe(
          true
        );
        return manifestId;
      }
      async function receipt(manifestId: string, outcome: 'succeeded' | 'failed' | 'unknown') {
        await deliveries.appendReceipt({
          scope: { tenantId },
          manifestId,
          receipt: { targetId: target.targetId, outcome },
          now: new Date()
        });
      }
      async function projected(manifestId: string, outcome: string) {
        const key = `delivery:${manifestId}:receipt:${target.targetId}:${outcome}`;
        return query(
          "SELECT event_id FROM session_events WHERE session_id=? AND source_kind='session' AND source_event_id=?",
          "SELECT event_id FROM session_events WHERE session_id=$1 AND source_kind='session' AND source_event_id=$2",
          [sessionId, key]
        );
      }
      it.each(['succeeded', 'failed'] as const)(
        'repairs a missing %s event exactly once without redelivery',
        async (outcome) => {
          const id = await claimed(),
            { service, deliver } = recovery();
          await receipt(id, outcome);
          expect(await projected(id, outcome)).toHaveLength(0);
          await service.recoverPending(1);
          await service.recoverPending(1);
          expect(await projected(id, outcome)).toHaveLength(1);
          expect(deliver).not.toHaveBeenCalled();
          expect(await deliveries.pendingTargets(1)).toEqual([]);
        }
      );
      it('repairs a terminal event behind an unreplayable unknown and rotates unresolved claims', async () => {
        const first = await claimed();
        await receipt(first, 'unknown');
        const next = await claimed();
        await receipt(next, 'unknown');
        const ready = await claimed();
        await receipt(ready, 'succeeded');
        const { service, deliver } = recovery(false);
        const execute = vi.spyOn(service, 'execute');
        try {
          await service.recoverPending(1);
          expect(await projected(ready, 'succeeded')).toHaveLength(1);
          await service.recoverPending(1);
          await service.recoverPending(1);
          expect(new Set(execute.mock.calls.slice(1).map(([, id]) => id))).toEqual(
            new Set([first, next])
          );
          expect(deliver).not.toHaveBeenCalled();
        } finally {
          execute.mockRestore();
          for (const id of [first, next]) {
            await receipt(id, 'failed');
            await service.execute({ tenantId }, id, target.targetId);
          }
        }
      });

      it.each(['failed', 'succeeded'] as const)(
        'rechecks a %s receipt committed by another worker during claim',
        async (outcome) => {
          const id = await claimed();
          const original = deliveries.claimTarget.bind(deliveries);
          const claim = vi
            .spyOn(deliveries, 'claimTarget')
            .mockImplementationOnce(async (input) => {
              await receipt(id, outcome);
              return original(input);
            });
          const { service, deliver } = recovery();
          try {
            await service.recoverPending(1);
            await service.recoverPending(1);
            expect(await projected(id, outcome)).toHaveLength(1);
            expect(deliver).not.toHaveBeenCalled();
          } finally {
            claim.mockRestore();
          }
        }
      );
      it('reaches an outstanding target behind more than eight settled manifests', async () => {
        const { service, deliver } = recovery();
        for (let i = 0; i < 9; i++) {
          const id = await claimed();
          await receipt(id, 'succeeded');
          await service.execute({ tenantId }, id, target.targetId);
        }
        const last = await claimed();
        expect(await deliveries.pendingTargets(1)).toEqual([
          { tenantId, manifestId: last, targetId: target.targetId }
        ]);
        await receipt(last, 'unknown');
        expect(await deliveries.pendingTargets(1)).toEqual([
          { tenantId, manifestId: last, targetId: target.targetId }
        ]);
        await service.recoverPending(1);
        expect(deliver).toHaveBeenCalledTimes(1);
        expect(await projected(last, 'succeeded')).toHaveLength(1);
        expect(await deliveries.pendingTargets(1)).toEqual([]);
      });
    }
  );
}

it.skipIf(!existsSync(pgConfig))(
  'upgrades existing PG highlights and scrubs legacy audit detail',
  async () => {
    const cleanup: Array<() => Promise<unknown>> = [];
    try {
      const config = await loadConfig(pgConfig);
      const pool = await openMigratedTestPool(config.database!, cleanup, '0417');
      const schema = (await pool.query('SELECT current_schema() AS name')).rows[0].name;
      const live = newEntityId(),
        old = newEntityId(),
        orphan = newEntityId();
      await pool.query(
        "INSERT INTO memory_records(id,scope_kind,scope_id,title,body,revision) VALUES($1,'global',$1,'memory','current',1)",
        [live]
      );
      for (const id of [old, orphan, live]) {
        await pool.query(
          `INSERT INTO highlights(id,tenant_id,scope_kind,scope_id,type,actor_kind,actor_id,title,source_kind,source_id,source_event_key,occurrence,redacted)
        VALUES($1,$2,'personal',$3,'quote','human',$3,'saved','memory_record',$1,$1,'{"nested":{"summary":"saved"}}',$4)`,
          [id, newEntityId(), newEntityId(), id === old]
        );
        await pool.query(
          "INSERT INTO highlight_ops(id,highlight_id,op,actor_kind,actor_id,detail) VALUES($1,$2,'edit','human',$3,'{\"note\":\"saved\"}')",
          [newEntityId(), id, newEntityId()]
        );
      }
      await migrate(pool, resolve('migrations'), schema);
      await migrate(pool, resolve('migrations'), schema);
      for (const [id, redacted, revision] of [
        [old, true, 1],
        [orphan, true, 2],
        [live, false, 1]
      ] as const) {
        const { rows } = await pool.query(
          'SELECT h.revision,h.redacted,h.title,h.occurrence,o.detail FROM highlights h JOIN highlight_ops o ON o.highlight_id=h.id WHERE h.id=$1',
          [id]
        );
        expect(rows[0]).toEqual({
          revision,
          redacted,
          title: redacted ? '记忆曾发生变化' : 'saved',
          occurrence: redacted ? {} : { nested: { summary: 'saved' } },
          detail: redacted ? {} : { note: 'saved' }
        });
      }
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  120000
);
