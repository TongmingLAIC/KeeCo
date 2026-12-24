import { createHash } from 'node:crypto';
import type { RunStatus } from '@keeco/contracts';
import type { DocumentActor, DocumentStore } from '@keeco/document';
import {
  conflict,
  isCollaborativeOfficeFormat,
  OfficeServiceError,
  type OfficeServiceOptions,
  type Operation,
  type OfficeCollaborationVersion
} from '@keeco/office';
import type { SqliteDatabase } from '@keeco/storage';
import { defineTable, sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import { officeWriteOperations } from '@keeco/document/task-policy';

const documentWrites = new Set<Operation>(officeWriteOperations);
const active = (status: RunStatus | null) =>
  status === 'pending' || status === 'running' || status === 'canceling';

export { OFFICE_USE_WRITING_GUIDANCE } from './writing-guidance.js';

export const officeUseWritesTable = defineTable({
  name: 'office_use_writes',
  columns: {
    tenant_id: { type: 'text' },
    owner_id: { type: 'text' },
    document_id: { type: 'text' },
    session_id: { type: 'text' },
    run_id: { type: 'text' },
    started_at: { type: 'integer' },
    version: { type: 'integer' },
    digest: { type: 'text' },
    name: { type: 'text' },
    previous_version: { type: 'integer' },
    previous_digest: { type: 'text' },
    previous_name: { type: 'text' }
  },
  unique: [['tenant_id', 'owner_id', 'document_id', 'run_id']],
  indexes: [
    {
      name: 'office_use_writes_session',
      columns: ['tenant_id', 'owner_id', 'session_id', 'started_at']
    }
  ]
});

const originalRevisions = defineTable({
  name: 'office_word_collaboration_revisions',
  columns: {
    tenant_id: { type: 'text' },
    owner_id: { type: 'text' },
    document_id: { type: 'text' },
    version: { type: 'integer' },
    digest: { type: 'text' },
    run_id: { type: 'text' },
    author: { type: 'text' },
    request_key: { type: 'text' },
    request_digest: { type: 'text' }
  },
  unique: [['tenant_id', 'owner_id', 'document_id', 'version']]
});

export const officeCollaborationRevisionsTable = defineTable({
  name: 'office_collaboration_revisions',
  unique: originalRevisions.unique,
  columns: { ...originalRevisions.columns, replay_safe: { type: 'integer' } }
});

// A staged write can roll back and even be followed by an identical revision.
// Only its own committed receipt and immutable document bytes establish authorship.
const committedOfficeRevisions = `FROM office_collaboration_revisions c
  JOIN document_revisions d ON d.tenant_id=c.tenant_id AND d.owner_user_id=c.owner_id
    AND d.document_id=c.document_id AND d.version=c.version AND d.content_digest=c.digest AND d.format IN ('docx','xlsx','pptx')
  JOIN document_receipts r ON r.tenant_id=c.tenant_id AND r.owner_user_id=c.owner_id
    AND r.document_id=c.document_id AND r.request_key=c.request_key AND r.request_digest=c.request_digest
  WHERE c.tenant_id=? AND c.owner_id=? AND c.document_id=?`;

export async function readOfficeCollaborationVersions(
  engine: StorageEngine,
  actor: DocumentActor,
  documentId: string,
  throughVersion: number,
  afterVersion = 0,
  runId?: string
): Promise<OfficeCollaborationVersion[]> {
  const { rows } = await engine.query(
    `SELECT MIN(version) AS first_version,MAX(version) AS last_version,author,
       MAX(CASE WHEN replay_safe=0 THEN version ELSE 0 END) AS last_unsafe FROM (
       SELECT c.version,c.run_id,c.author,c.replay_safe,
         c.version-ROW_NUMBER() OVER (PARTITION BY c.run_id,c.author ORDER BY c.version) AS segment
       ${committedOfficeRevisions} AND c.version>? AND c.version<=?${runId === undefined ? '' : ' AND c.run_id=?'}
     ) revisions GROUP BY run_id,author,segment ORDER BY MIN(version)`,
    [
      actor.tenantId,
      actor.userId,
      documentId,
      afterVersion,
      throughVersion,
      ...(runId === undefined ? [] : [runId])
    ]
  );
  return rows.flatMap(({ first_version, last_version, author, last_unsafe }) =>
    author === 'agent' || author === 'human'
      ? [
          {
            first: Number(first_version),
            last: Number(last_version),
            author,
            replaySafeAfter: Math.max(Number(first_version) - 1, Number(last_unsafe))
          }
        ]
      : []
  );
}

type ReadRun = (
  actor: DocumentActor,
  runId: string
) => Promise<{ sessionId: string; status: RunStatus } | null>;

/** A SQLite host creates its write ledger when it opens; the Web host's comes from `migrations/`. */
export async function openOfficeUseWrites(
  db: SqliteDatabase,
  documents: Pick<DocumentStore, 'readRevisionMetadata'>,
  readRun: ReadRun
) {
  const domain = 'office-use-writes';
  const version = Number(
    (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [domain])).rows[0]
      ?.version ?? 0
  );
  const original = [
    {
      sql: `CREATE TABLE office_use_writes (
        tenant_id TEXT NOT NULL, owner_id TEXT NOT NULL, document_id TEXT NOT NULL,
        session_id TEXT NOT NULL, run_id TEXT NOT NULL, started_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (tenant_id,owner_id,document_id,run_id))`
    },
    {
      sql: `CREATE INDEX office_use_writes_session ON office_use_writes
        (tenant_id,owner_id,session_id,started_at DESC)`
    }
  ];
  // Two v1 schemas shipped in development. Preserve both recorded checksums.
  const expanded = [
    {
      sql: original[0]!.sql.replace(
        '        PRIMARY KEY',
        `        previous_version INTEGER NOT NULL DEFAULT 0, previous_digest TEXT NOT NULL DEFAULT '',
        previous_name TEXT NOT NULL DEFAULT '',
        PRIMARY KEY`
      )
    },
    original[1]!
  ];
  const recorded = (
    await db.query('SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=1', [
      domain
    ])
  ).rows[0]?.checksum;
  const hasPrevious =
    recorded === createHash('sha256').update(JSON.stringify(expanded)).digest('hex');
  if (version <= 1) await db.migrate(domain, 1, hasPrevious ? expanded : original);
  await db.migrate(
    domain,
    2,
    hasPrevious
      ? []
      : [
          {
            sql: 'ALTER TABLE office_use_writes ADD COLUMN previous_version INTEGER NOT NULL DEFAULT 0'
          },
          {
            sql: "ALTER TABLE office_use_writes ADD COLUMN previous_digest TEXT NOT NULL DEFAULT ''"
          },
          { sql: "ALTER TABLE office_use_writes ADD COLUMN previous_name TEXT NOT NULL DEFAULT ''" }
        ]
  );
  const engine = sqliteEngine(db);
  const revisions = 'office-word-collaboration-revisions';
  const installed = (
    await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [revisions])
  ).rows[0];
  if (Number(installed?.version ?? 0) <= 1)
    await db.migrate(
      revisions,
      1,
      engine.createTable(originalRevisions).map((sql) => ({ sql }))
    );
  await db.migrate(revisions, 2, [
    {
      sql: 'ALTER TABLE office_word_collaboration_revisions RENAME TO office_collaboration_revisions'
    },
    {
      sql: 'ALTER TABLE office_collaboration_revisions ADD COLUMN replay_safe integer NOT NULL DEFAULT 0'
    }
  ]);
  return createOfficeUseWrites(engine, documents, readRun);
}

/** Office Use write ownership lasts across tool calls and process restarts.
 * Claims are taken inside the document's serialized transaction. A staged
 * revision is visible only when its digest matches a committed document revision. */
export function createOfficeUseWrites(
  engine: StorageEngine,
  documents: Pick<DocumentStore, 'readRevisionMetadata'>,
  readRun: ReadRun
) {
  const activity: NonNullable<OfficeServiceOptions['writeActivity']> = {
    collaborationVersions: (actor, documentId, throughVersion, afterVersion, runId) =>
      readOfficeCollaborationVersions(
        engine,
        actor,
        documentId,
        throughVersion,
        afterVersion,
        runId
      ),
    async before(context, operation, current) {
      if (
        !documentWrites.has(operation) ||
        (current.format && !isCollaborativeOfficeFormat(current.format))
      )
        return;
      const { actor } = context;
      const scope = [actor.tenantId, actor.userId, current.id];
      const runId =
        context.source === 'model' && context.application?.kind === 'agent'
          ? context.application.principal.runId
          : undefined;
      const run = runId ? await readRun(actor, runId) : null;
      const writer = run && runId ? { ...run, runId } : undefined;
      const {
        rows: [latest]
      } = await engine.query(
        `SELECT run_id FROM office_use_writes
         WHERE tenant_id=? AND owner_id=? AND document_id=? ORDER BY started_at DESC,run_id DESC LIMIT 1`,
        scope
      );
      let activityRunId = writer?.runId;
      if (latest && latest.run_id !== activityRunId) {
        const other = await readRun(actor, String(latest.run_id));
        if (active(other?.status ?? null)) {
          if (
            context.source !== 'human' ||
            (context.application && context.application.kind !== 'human') ||
            !isCollaborativeOfficeFormat(current.format)
          )
            throw new OfficeServiceError(
              'document_write_locked',
              'OfficeUse 正在写入这份文档，请等写入结束后再编辑。'
            );
          // Only advance an already committed writing session. A failed first agent write
          // must never turn a later human save into the run's first visible revision.
          const { rows } = await engine.query(
            `SELECT 1 ${committedOfficeRevisions} AND c.run_id=? LIMIT 1`,
            [...scope, String(latest.run_id)]
          );
          if (rows.length) activityRunId = String(latest.run_id);
        }
      }

      if (!activityRunId) return;
      if (writer && writer.status !== 'running') throw conflict('本次 OfficeUse 写入已经停止。');
      if (writer && latest?.run_id !== writer.runId) {
        await engine.query(
          `INSERT INTO office_use_writes (tenant_id,owner_id,document_id,session_id,run_id,started_at,
             version,digest,name,previous_version,previous_digest,previous_name)
           VALUES (?,?,?,?,?,?,0,'','',0,'','') ON CONFLICT DO NOTHING`,
          [...scope, writer.sessionId, writer.runId, Date.now()]
        );
      }
      return async (next, receipt) => {
        if (!isCollaborativeOfficeFormat(next.format)) return;
        await engine.query(
          `INSERT INTO office_collaboration_revisions
               (tenant_id,owner_id,document_id,version,digest,run_id,author,request_key,request_digest,replay_safe)
             VALUES (?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT (tenant_id,owner_id,document_id,version) DO UPDATE SET
               digest=excluded.digest,run_id=excluded.run_id,author=excluded.author,
               request_key=excluded.request_key,request_digest=excluded.request_digest,replay_safe=excluded.replay_safe`,
          [
            ...scope,
            next.version,
            next.digest,
            activityRunId,
            writer ? 'agent' : 'human',
            receipt.key,
            receipt.digest,
            receipt.replaySafe ? 1 : 0
          ]
        );
        if (!receipt.publish) return;
        await engine.query(
          `UPDATE office_use_writes SET
             previous_version=CASE WHEN version=? AND digest=? THEN version ELSE previous_version END,
             previous_digest=CASE WHEN version=? AND digest=? THEN digest ELSE previous_digest END,
             previous_name=CASE WHEN version=? AND digest=? THEN name ELSE previous_name END,
             version=?,digest=?,name=?
           WHERE tenant_id=? AND owner_id=? AND document_id=? AND run_id=?`,
          [
            current.version,
            current.digest,
            current.version,
            current.digest,
            current.version,
            current.digest,
            next.version,
            next.digest,
            next.sourceName,
            ...scope,
            activityRunId
          ]
        );
      };
    }
  };

  return {
    activity,
    async list(actor: DocumentActor, sessionId: string) {
      const { rows } = await engine.query(
        `SELECT w.*,h.version AS head_version,h.content_digest AS head_digest,h.format AS head_format
         FROM office_use_writes w JOIN document_revisions h
           ON h.tenant_id=w.tenant_id AND h.owner_user_id=w.owner_id AND h.document_id=w.document_id
           AND h.version=(SELECT MAX(m.version) FROM document_revisions m
             WHERE m.tenant_id=w.tenant_id AND m.owner_user_id=w.owner_id AND m.document_id=w.document_id)
         WHERE w.tenant_id=? AND w.owner_id=? AND w.session_id=? AND w.version>0
         ORDER BY w.started_at DESC,w.run_id DESC LIMIT 24`,
        [actor.tenantId, actor.userId, sessionId]
      );
      const statuses = new Map<string, Promise<Awaited<ReturnType<typeof readRun>>>>();
      const writes = await Promise.all(
        rows.map(async (row) => {
          const documentId = String(row.document_id);
          const runId = String(row.run_id);
          const head = Number(row.head_version);
          const staged = Number(row.version);
          const matches = async (version: number, digest: unknown) => {
            if (version <= 0 || head < version) return false;
            if (head === version) return row.head_digest === digest;
            return (
              (await documents.readRevisionMetadata(actor, documentId, version)).digest === digest
            );
          };
          const latest = await matches(staged, row.digest);
          const version = latest ? staged : Number(row.previous_version);
          if (!latest && !(await matches(version, row.previous_digest))) return;
          const status = statuses.get(runId) ?? readRun(actor, runId);
          statuses.set(runId, status);
          const run = await status;
          if (run?.sessionId !== sessionId) return;
          return {
            documentId,
            runId,
            format: String(row.head_format),
            version,
            name: String(latest ? row.name : row.previous_name),
            startedAt: Number(row.started_at),
            status: active(run.status)
              ? 'writing'
              : run.status === 'succeeded'
                ? 'finished'
                : 'stopped'
          } as const;
        })
      );
      return writes.filter((write) => write !== undefined);
    }
  };
}
