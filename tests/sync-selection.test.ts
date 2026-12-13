import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  DocumentSyncDomain,
  SessionSyncDomain,
  assertCursorBound,
  cursorFor,
  decodeCursor,
  normalizeSyncSelection,
  type SyncAuthorizationSnapshot,
  type SyncScope,
  openSqliteSessionStore
} from '@keeco/session';

/**
 * EC-05b explicit selection bounds (S09, source only; executed by A05).
 *
 * A subscription names the resources it may project. A new sibling in a
 * directory that was already referenced must NOT enter the stream, and an
 * empty allow-list must select nothing rather than degrading to "everything".
 * Changing the selection changes the projection generation, so old cursors are
 * refused instead of being reused for a different range.
 */

let dir: string;
let db: SqliteDatabase;

const query = (sql: string, params: readonly (string | number | null)[]) =>
  db.query(sql, [...params]).then((result) => result.rows as Record<string, unknown>[]);

const sqlite = () => (_index: number) => '?';

/**
 * S16: freeze the lagging window at `through = now` (default D = 60s ⇒ the
 * clock reports `now + 60_000`). Keeps the horizon deterministic instead of
 * letting the host clock decide what the fixture timestamps mean.
 */
const horizonAt = (now: number) => ({ clock: async () => now + 60_000 });

const scopeFor = (kind: SyncScope['resourceKind'], resourceId = ''): SyncScope => ({
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: kind,
  resourceId
});

const authorization = (projection: string): SyncAuthorizationSnapshot => ({
  generation: '0',
  projection
});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-sync-selection-'));
  db = await SqliteDatabase.open(join(dir, 'selection.db'));
  await openSqliteSessionStore(db);
  await db.transaction([
    {
      sql: `CREATE TABLE document_revisions (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
        version INTEGER NOT NULL, content_digest TEXT NOT NULL, format TEXT NOT NULL,
        source_name TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, owner_user_id, document_id, version))`
    }
  ]);
  await db.transaction([
    {
      sql: `INSERT INTO sessions (id,tenant_id,workspace_id,owner_id,title,created_at,updated_at) VALUES
        ('s-old','t1','w1','u1','old','1970-01-01T00:00:01.000Z','1970-01-01T00:00:01.000Z'),
        ('s-new','t1','w1','u1','new','1970-01-01T00:00:03.000Z','1970-01-01T00:00:03.000Z'),
        ('s-other','t1','w2','u1','other','1970-01-01T00:00:04.000Z','1970-01-01T00:00:04.000Z')`
    },
    {
      sql: `INSERT INTO document_revisions VALUES
        ('t1','u1','d1',1,'sha256:v1','text/markdown','one.md',1000),
        ('t1','u1','d2',1,'sha256:d2','text/markdown','two.md',2000)`
    }
  ]);
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('session selection', () => {
  it('applies the workspace allow-list and the time window to both pages and the boundary', async () => {
    const domain = new SessionSyncDomain(query, {
      placeholder: sqlite(),
      selection: { workspaceIds: ['w1'], since: new Date(2000).toISOString() }
    });
    const scope = scopeFor('session');
    const page = await domain.snapshot(scope, {
      cursor: null,
      limit: 10,
      authorization: authorization(domain.projectionGeneration)
    });
    expect(page.items.map((item) => item.id)).toEqual(['s-new']);
    // The boundary is computed over the same filtered set, so the hidden
    // workspace row cannot advance the watermark.
    expect(page.highWater.value).toBe('3000');
  });

  it('treats an explicitly empty allow-list as "nothing", never as "all"', async () => {
    const domain = new SessionSyncDomain(query, {
      placeholder: sqlite(),
      selection: { resourceIds: [] }
    });
    const page = await domain.snapshot(scopeFor('session'), {
      cursor: null,
      limit: 10,
      authorization: authorization(domain.projectionGeneration)
    });
    expect(page.items).toEqual([]);
    expect(page.highWater.value).toBe('0');
  });

  it('refuses a workspace bound that the resource kind cannot express', () => {
    expect(
      () =>
        new DocumentSyncDomain(query, {
          placeholder: sqlite(),
          selection: { workspaceIds: ['w1'] }
        })
    ).toThrowError(/workspace\/project allow-list/);
  });
});

describe('document selection (S09)', () => {
  it('projects only the confirmed documents and never widens to a new sibling', async () => {
    const selected = new Set(['d1']);
    const domain = new DocumentSyncDomain(query, {
      placeholder: sqlite(),
      selection: { resourceIds: [...selected] }
    });
    const scope = scopeFor('document');
    const first = await domain.snapshot(scope, {
      cursor: null,
      limit: 10,
      authorization: authorization(domain.projectionGeneration)
    });
    expect(first.items.map((item) => item.id)).toEqual(['d1']);
    expect(first.items[0]?.version).toBe(1);

    // A sensitive document appears in the same "shared directory" after the
    // subscription was confirmed.
    await db.transaction([
      {
        sql: `INSERT INTO document_revisions VALUES
          ('t1','u1','sensitive',1,'sha256:secret','text/plain','secret.txt',5000)`
      }
    ]);
    const second = await domain.snapshot(scope, {
      cursor: null,
      limit: 10,
      authorization: authorization(domain.projectionGeneration)
    });
    expect(second.items.map((item) => item.id)).toEqual(['d1']);
    // Selection is stable: the same confirmation keeps the same generation.
    expect(second.highWater.value).toBe(first.highWater.value);
  });

  it('keeps the same selection on the incremental stream', async () => {
    const domain = new DocumentSyncDomain(query, {
      placeholder: sqlite(),
      ...horizonAt(6000),
      selection: { resourceIds: ['d1'] }
    });
    const scope = scopeFor('document');
    const page = await domain.snapshot(scope, {
      cursor: null,
      limit: 10,
      authorization: authorization(domain.projectionGeneration)
    });
    const baseline = cursorFor(
      scope,
      authorization(domain.projectionGeneration),
      page.highWater.value,
      page.position,
      undefined,
      Number(page.highWater.value)
    );
    await db.transaction([
      {
        sql: `INSERT INTO document_revisions VALUES
          ('t1','u1','d1',2,'sha256:v2','text/markdown','one.md',6000),
          ('t1','u1','d2',2,'sha256:d2v2','text/markdown','two.md',7000)`
      }
    ]);
    const delta = await domain.incremental(scope, {
      cursor: baseline,
      limit: 10,
      authorization: authorization(domain.projectionGeneration)
    });
    expect(delta.changes.map((change) => [change.resourceId, change.version])).toEqual([
      ['d1', 'r2']
    ]);
    expect(delta.highWater.value).toBe('6000');
  });

  it('does not reuse a cursor minted under another selection', async () => {
    const before = new DocumentSyncDomain(query, {
      placeholder: sqlite(),
      selection: { resourceIds: ['d1'] }
    });
    const after = new DocumentSyncDomain(query, {
      placeholder: sqlite(),
      selection: { resourceIds: ['d1', 'd2'] }
    });
    expect(after.projectionGeneration).not.toBe(before.projectionGeneration);

    const scope = scopeFor('document');
    const cursor = cursorFor(
      scope,
      authorization(before.projectionGeneration),
      '2000',
      '',
      undefined,
      2000
    );
    expect(() =>
      assertCursorBound(decodeCursor(cursor), scope, authorization(after.projectionGeneration))
    ).toThrowError(/Projection changed/);
  });

  it('normalizes an unordered, duplicated allow-list to one stable generation', () => {
    const a = normalizeSyncSelection(
      { resourceIds: ['d2', 'd1', 'd2'] },
      { resourceId: true, workspace: false }
    );
    const b = normalizeSyncSelection(
      { resourceIds: ['d1', 'd2'] },
      { resourceId: true, workspace: false }
    );
    expect(a.resourceIds).toEqual(['d1', 'd2']);
    expect(a.generation).toBe(b.generation);
    expect(
      normalizeSyncSelection(undefined, { resourceId: true, workspace: false }).generation
    ).toBeNull();
  });

  it('rejects an unparseable time window instead of silently syncing everything', () => {
    expect(() =>
      normalizeSyncSelection({ since: 'yesterday' }, { resourceId: true, workspace: false })
    ).toThrowError(/ISO-8601/);
  });
});
