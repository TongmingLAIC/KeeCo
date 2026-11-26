import type { FastifyInstance } from 'fastify';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { keeTargetSchema, type KeeSyncHeader } from '@keeco/contracts';
import type { SessionSqliteDatabase } from '@keeco/session';
import { applyDomainMigrations } from '@keeco/storage/driver';
import type { ConnectedPeerSessions, PeerSessionRequest } from '@keeco/connections';
import type { LocalActor } from '../app-core.js';
import type { SessionMemoryStore } from '../session-memory.js';
import type { KeeStore } from './store.js';
import type { KeeSigningIdentity } from './signing.js';

export async function registerKeeSync(
  app: FastifyInstance,
  db: SessionSqliteDatabase,
  store: KeeStore,
  signer: KeeSigningIdentity,
  options: {
    current: () => Promise<LocalActor | null>;
    memory: SessionMemoryStore;
    cloud: ConnectedPeerSessions;
    canRead: (actor: LocalActor, sessionId: string) => Promise<boolean>;
  }
) {
  await db.coordinate('kee-session-sync:initialize', async () => {
    await applyDomainMigrations(db, 'kee-session-sync', [
      {
        version: 1,
        statements: [
          {
            sql: `CREATE TABLE kee_sync_subscriptions(
    id TEXT PRIMARY KEY,owner_id TEXT NOT NULL REFERENCES host_owners(owner_id),source_session TEXT NOT NULL,
    target TEXT NOT NULL,enabled INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0,digest TEXT,last_sent TEXT,status TEXT NOT NULL,
    UNIQUE(owner_id,source_session,target))`
          }
        ]
      },
      {
        version: 2,
        statements: [
          {
            sql: 'ALTER TABLE kee_sync_subscriptions ADD COLUMN control_revision INTEGER NOT NULL DEFAULT 0'
          }
        ]
      },
      {
        version: 3,
        statements: [{ sql: 'ALTER TABLE kee_sync_subscriptions ADD COLUMN token TEXT' }]
      },
      {
        version: 4,
        statements: [
          {
            sql: "CREATE INDEX IF NOT EXISTS kee_sync_subscriptions_owner_status_idx ON kee_sync_subscriptions(owner_id) WHERE status<>'stopped'"
          }
        ]
      }
    ]);
    await db.migrate('kee-sync-history', 1, [
      {
        sql: `CREATE TABLE kee_sync_history(
    subscription TEXT NOT NULL REFERENCES kee_sync_subscriptions(id),revision INTEGER NOT NULL,
    subject TEXT NOT NULL,withdrawal INTEGER NOT NULL,requested TEXT NOT NULL,confirmed TEXT,
    PRIMARY KEY(subscription,revision))`
      }
    ]);
  });
  const active = new Set<string>();
  const stop = new AbortController();
  let running: Promise<void> | undefined;
  const list = async (ownerId: string) =>
    (
      await db.query(
        'SELECT id,source_session,target,enabled,status,last_sent FROM kee_sync_subscriptions WHERE owner_id=? ORDER BY rowid DESC',
        [ownerId]
      )
    ).rows.map((r) => ({
      id: r.id,
      sourceSessionId: r.source_session,
      target: keeTargetSchema.parse(JSON.parse(String(r.target))),
      enabled: !!r.enabled,
      status: r.status,
      lastSent: r.last_sent
    }));
  const work = async (actor: LocalActor, id: string) => {
    if (active.has(id) || stop.signal.aborted) return;
    active.add(id);
    let controlRevision: number | undefined;
    try {
      const row = (
        await db.query('SELECT * FROM kee_sync_subscriptions WHERE id=? AND owner_id=?', [
          id,
          actor.ownerId
        ])
      ).rows[0];
      if (!row || row.status === 'stopped') return;
      controlRevision = Number(row.control_revision);
      const target = keeTargetSchema.parse(JSON.parse(String(row.target))),
        sourceSession = String(row.source_session);
      const subject = await store.identity(actor),
        identity = await signer.publicIdentity(subject);
      const stillLocal = !(await store.homeSource(actor.ownerId));
      const consent = !!row.enabled && stillLocal && (await options.canRead(actor, sourceSession));
      const snapshot = () =>
        store.withRead(actor, async () => {
          const shared = await store.sharedSession(actor, sourceSession);
          const memory = await options.memory.read(actor, sourceSession);
          const doc = JSON.stringify({
            ...shared,
            identity,
            title: shared.events[0]?.sessionTitle ?? '会话记忆',
            memory
          });
          if (Buffer.byteLength(doc) > 16 * 1024 * 1024) throw new Error('too_large');
          return gzipSync(doc);
        });
      const raw = consent ? await snapshot() : Buffer.alloc(0);
      const digest = createHash('sha256').update(raw).digest('hex');
      if (raw.length > 9000 * 1024) throw new Error('too_large');
      if (
        row.digest === digest &&
        row.status === 'synced' &&
        Date.now() - Date.parse(String(row.last_sent)) < 45_000
      )
        return;
      const revision = row.digest === digest ? Number(row.revision) : Number(row.revision) + 1;
      const parts = Math.max(1, Math.ceil(raw.length / 9000));
      const header: KeeSyncHeader = {
        operation: 'kee-session-sync-v1',
        issuedAt: new Date().toISOString(),
        identity,
        target,
        stream: id,
        sourceSession,
        revision,
        digest,
        parts,
        stopped: !consent
      };

      const claimed = await db.query(
        "UPDATE kee_sync_subscriptions SET revision=?,digest=?,status='sending' WHERE owner_id=? AND id=? AND control_revision=?",
        [revision, digest, actor.ownerId, id, controlRevision]
      );
      if (!claimed.changes) return;
      await db.query(
        'INSERT INTO kee_sync_history(subscription,revision,subject,withdrawal,requested) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING',
        [id, revision, subject, consent ? 0 : 1, new Date().toISOString()]
      );
      for (let part = 0; part < parts; part++) {
        if (stop.signal.aborted) return;
        if (consent && (part === 0 || part === parts - 1) && !raw.equals(await snapshot())) return;
        const live = (
          await db.query(
            'SELECT 1 FROM kee_sync_subscriptions WHERE owner_id=? AND id=? AND control_revision=?',
            [actor.ownerId, id, controlRevision]
          )
        ).rows[0];
        if (
          !live ||
          (await options.current())?.ownerId !== actor.ownerId ||
          (consent &&
            ((await store.homeSource(actor.ownerId)) ||
              !(await options.canRead(actor, sourceSession))))
        )
          return;
        header.issuedAt = new Date().toISOString();
        const signature = await signer.sign(subject, header);
        const packet: PeerSessionRequest = {
          version: 1,
          ...target,
          method: 'POST',
          path: '/api/v1/sessions/' + target.sessionId + '/kee/sync',
          query: {},
          body: {
            header,
            part,
            signature,
            data: raw.subarray(part * 9000, (part + 1) * 9000).toString('base64url')
          }
        };
        const send = () => options.cloud.request(actor.ownerId, packet);
        const response = consent ? await store.withRead(actor, send) : await send();
        const receipt = z
          .object({
            status: z.literal(200),
            body: z.object({
              revision: z.literal(revision),
              digest: z.literal(digest),
              complete: z.boolean()
            })
          })
          .safeParse(response);
        if (!receipt.success || (part === parts - 1 && !receipt.data.body.complete))
          throw new Error('no_receipt');
        if (receipt.data.body.complete) break;
      }
      await db.query(
        'UPDATE kee_sync_history SET confirmed=COALESCE(confirmed,?) WHERE subscription=? AND revision=?',
        [new Date().toISOString(), id, revision]
      );
      await db.query(
        'UPDATE kee_sync_subscriptions SET status=?,last_sent=? WHERE owner_id=? AND id=? AND revision=? AND control_revision=?',
        [
          consent ? 'synced' : row.enabled ? 'unavailable' : 'stopped',
          new Date().toISOString(),
          actor.ownerId,
          id,
          revision,
          controlRevision
        ]
      );
    } catch (error) {
      if (controlRevision !== undefined)
        await db.query(
          'UPDATE kee_sync_subscriptions SET status=? WHERE owner_id=? AND id=? AND control_revision=?',
          [
            error instanceof Error && error.message === 'too_large' ? 'too_large' : 'unavailable',
            actor.ownerId,
            id,
            controlRevision
          ]
        );
    } finally {
      active.delete(id);
    }
  };
  const tick = () => {
    if (running || stop.signal.aborted) return;
    running = (async () => {
      const actor = await options.current();
      if (!actor) return;
      const rows = (
        await db.query(
          "SELECT id FROM kee_sync_subscriptions WHERE owner_id=? AND status<>'stopped' ORDER BY rowid",
          [actor.ownerId]
        )
      ).rows;
      for (const r of rows) {
        if (stop.signal.aborted) break;
        await work(actor, String(r.id));
      }
    })()
      .catch(() => app.log.warn('Kee 会话同步暂不可用'))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, 15000);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    stop.abort();
    await running;
  });
  app.get('/api/v1/kee/sync', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const actor = request.localActor;
    if (!actor) return reply.code(401).send();
    const history = (
      await db.query(
        `SELECT h.subscription,h.revision,h.subject,h.withdrawal,h.requested,h.confirmed
      FROM kee_sync_history h JOIN kee_sync_subscriptions s ON s.id=h.subscription WHERE s.owner_id=? ORDER BY h.requested DESC`,
        [actor.ownerId]
      )
    ).rows;
    return { subscriptions: await list(actor.ownerId), history };
  });
  app.post('/api/v1/kee/sync', async (request, reply) => {
    const actor = request.localActor;
    if (!actor) return reply.code(401).send();
    if (request.headers.origin !== request.protocol + '://' + request.host)
      return reply.code(403).send();
    const parsed = z
      .discriminatedUnion('action', [
        z.strictObject({
          action: z.literal('start'),
          sourceSessionId: z.uuidv7(),
          target: keeTargetSchema
        }),
        z.strictObject({ action: z.literal('stop'), id: z.uuidv7() })
      ])
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    const input = parsed.data;
    if (input.action === 'start') {
      if (
        (await store.homeSource(actor.ownerId)) ||
        !(await options.canRead(actor, input.sourceSessionId))
      )
        return reply.code(403).send();
      const groups = await options.cloud.list(actor.ownerId, true);
      const card = await signer.publicIdentity(await store.identity(actor));
      if (
        !groups.some(
          (g) =>
            g.state === 'available' &&
            g.deviceId === input.target.targetDeviceId &&
            g.sessions.some(
              (s) =>
                s.id === input.target.sessionId &&
                s.grantId === input.target.grantId &&
                s.pairingId === input.target.pairingId &&
                s.keeIdentity === card &&
                s.actions.includes('kee.sync')
            )
        )
      )
        return reply.code(409).send({ error: { message: '没有可用的企业同步授权。' } });
      await db.query(
        `INSERT INTO kee_sync_subscriptions(id,owner_id,source_session,target,enabled,status) VALUES(?,?,?,?,1,'queued')
        ON CONFLICT(owner_id,source_session,target) DO UPDATE SET enabled=1,status='queued',control_revision=control_revision+1 WHERE enabled=0`,
        [newEntityId(), actor.ownerId, input.sourceSessionId, JSON.stringify(input.target)]
      );
    } else
      await db.query(
        "UPDATE kee_sync_subscriptions SET enabled=0,status='stopping',control_revision=control_revision+1 WHERE owner_id=? AND id=? AND enabled=1",
        [actor.ownerId, input.id]
      );
    tick();
    return { subscriptions: await list(actor.ownerId) };
  });
}
