import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  ArtifactSyncDomain,
  DocumentSyncDomain,
  MemorySyncDomain,
  ModelConfigSyncDomain,
  SessionSyncDomain,
  cursorFor,
  type SyncAuthorizationSnapshot,
  type SyncScope
} from '@keeco/session';
import { migrateSqliteModelCatalog } from '@keeco/model-gateway';

/**
 * EC-05b domain adapters (source only): membership-scoped visibility,
 * tombstone deletes and owner/platform projection. Executed by A05.
 */

let dir: string;
let db: SqliteDatabase;

const query = (sql: string, params: readonly (string | number | null)[]) =>
  db.query(sql, [...params]).then((result) => result.rows as Record<string, unknown>[]);

const sqlite = () => (_index: number) => '?';

const scopeFor = (id: string, kind: SyncScope['resourceKind']): SyncScope => ({
  tenantId: 't1',
  principal: { type: 'user', id },
  resourceKind: kind,
  resourceId: ''
});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-sync-domains-'));
  db = await SqliteDatabase.open(join(dir, 'domains.db'));
  await db.transaction([
    {
      sql: `CREATE TABLE sessions (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, lifecycle TEXT NOT NULL,
        title TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL,next_event_seq INTEGER NOT NULL DEFAULT 1)`
    },
    {
      sql: `CREATE TABLE session_memberships (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
        principal_type TEXT NOT NULL, principal_id TEXT NOT NULL, status TEXT NOT NULL)`
    },
    {
      sql: `CREATE TABLE artifacts (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL,
        media_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, digest TEXT,
        status TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL)`
    },
    {
      sql: `CREATE TABLE document_revisions (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
        version INTEGER NOT NULL, content_digest TEXT NOT NULL, format TEXT NOT NULL,
        source_name TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, owner_user_id, document_id, version))`
    },
    {
      sql: `CREATE TABLE memory_records (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL,
        enabled INTEGER NOT NULL, deleted INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
    }
  ]);
  await db.transaction([
    {
      sql: `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,revision,updated_at) VALUES
        ('s1','t1','w1','human','u1','open','one',1,'1970-01-01T00:00:01.000Z'),
        ('s2','t1','w1','human','u2','open','two',1,'1970-01-01T00:00:01.000Z'),
        ('s3','t1','w1','human','u2','open','three',1,'1970-01-01T00:00:01.000Z')`
    },
    {
      sql: `INSERT INTO session_memberships VALUES ('m1','s2','t1','human','u3','active')`
    },
    {
      sql: `INSERT INTO artifacts VALUES
        ('a1','t1','mine','text/plain',3,'sha256:aaa','available','u1','1970-01-01T00:00:01.000Z'),
        ('a2','t1','theirs','text/plain',3,'sha256:bbb','available','u2','1970-01-01T00:00:01.000Z'),
        ('a3','t1','gone','text/plain',3,'sha256:ccc','deleted','u1','1970-01-01T00:00:01.500Z')`
    },
    {
      sql: `INSERT INTO document_revisions VALUES
        ('t1','u1','d1',1,'sha256:v1','text/markdown','one.md',1000),
        ('t1','u1','d2',1,'sha256:d2','text/markdown','two.md',2000),
        ('t1','u1','d1',2,'sha256:v2','text/markdown','one.md',3000),
        ('t1','u2','d3',1,'sha256:d3','text/markdown','three.md',1500)`
    },
    {
      sql: `INSERT INTO memory_records VALUES
        ('m1','t1','personal','u1','one',1,1,0,1000),
        ('m2','t1','personal','u1','gone',2,0,1,1500),
        ('m3','t1','team','team-1','shared',1,1,0,1200),
        ('m4','t1','personal','u2','theirs',1,1,0,900)`
    }
  ]);
  await migrateSqliteModelCatalog(db);
  await db.transaction([
    {
      sql: `INSERT INTO models (id,tenant_id,provider_id,owner_user_id,model_id,upstream_model_id,
          status,deleted,created_at,updated_at) VALUES
        ('m-platform','t1','p1',NULL,'m1','m1','enabled',0,'1970-01-01T00:00:01.000Z','1970-01-01T00:00:01.000Z'),
        ('m-mine','t1','p1','u1','m2','m2','enabled',0,'1970-01-01T00:00:01.000Z','1970-01-01T00:00:01.200Z'),
        ('m-theirs','t1','p1','u2','m3','m3','enabled',0,'1970-01-01T00:00:01.000Z','1970-01-01T00:00:01.200Z')`
    },
    {
      sql: `INSERT INTO model_grants (id,tenant_id,model_catalog_id,scope,subject_id,status,deleted,
          created_at,updated_at)
        VALUES ('g1','t1','m-platform','user','u1','active',1,'1970-01-01T00:00:01.000Z','1970-01-01T00:00:01.500Z')`
    }
  ]);
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('SessionSyncDomain', () => {
  it('projects only sessions the principal owns or is an active member of', async () => {
    const domain = new SessionSyncDomain(query, { placeholder: sqlite() });
    const authorization: SyncAuthorizationSnapshot = {
      generation: '0',
      projection: domain.projectionGeneration
    };
    const owner = await domain.snapshot(scopeFor('u1', 'session'), {
      cursor: null,
      limit: 10,
      authorization
    });
    expect(owner.items.map((item) => item.id)).toEqual(['s1']);
    expect(owner.highWater.value).toBe('1000');

    const member = await domain.snapshot(scopeFor('u3', 'session'), {
      cursor: null,
      limit: 10,
      authorization
    });
    expect(member.items.map((item) => item.id)).toEqual(['s2']);
  });

  it('delivers a tombstoned lifecycle as a delete change', async () => {
    const domain = new SessionSyncDomain(query, { placeholder: sqlite() });
    const scope = scopeFor('u1', 'session');
    const authorization: SyncAuthorizationSnapshot = {
      generation: '0',
      projection: domain.projectionGeneration
    };
    await db.transaction([
      {
        sql: "UPDATE sessions SET lifecycle='tombstoned', revision=2, updated_at='1970-01-01T00:00:02.000Z' WHERE id='s1'"
      }
    ]);
    const baseline = cursorFor(scope, authorization, '1000', '1000|s1', undefined, 1000);
    const page = await domain.incremental(scope, {
      cursor: baseline,
      limit: 10,
      authorization,
      highWater: { value: '1000', committedAt: '' }
    });
    expect(page.changes).toHaveLength(1);
    expect(page.changes[0]).toMatchObject({ kind: 'delete', resourceId: 's1' });
  });
});

describe('ArtifactSyncDomain', () => {
  it('keeps creators separate and reports deletions', async () => {
    const domain = new ArtifactSyncDomain(query, { placeholder: sqlite() });
    const scope = scopeFor('u1', 'artifact');
    const authorization: SyncAuthorizationSnapshot = {
      generation: '0',
      projection: domain.projectionGeneration
    };
    const page = await domain.snapshot(scope, { cursor: null, limit: 10, authorization });
    expect(page.items.map((item) => item.id).sort()).toEqual(['a1', 'a3']);
    const incremental = await domain.incremental(scope, {
      cursor: cursorFor(scope, authorization, '999', '999|', undefined, 999),
      limit: 10,
      authorization
    });
    const deleted = incremental.changes.find((change) => change.resourceId === 'a3');
    expect(deleted?.kind).toBe('delete');
  });
});

describe('ModelConfigSyncDomain', () => {
  it('shows platform rows plus the principal’s own grants only', async () => {
    const domain = new ModelConfigSyncDomain(query, { placeholder: sqlite() });
    const scope = scopeFor('u1', 'model-config');
    const authorization: SyncAuthorizationSnapshot = {
      generation: '0',
      projection: domain.projectionGeneration
    };
    const page = await domain.snapshot(scope, { cursor: null, limit: 10, authorization });
    expect(page.items.map((item) => item.id).sort()).toEqual(['g1', 'm-mine', 'm-platform']);
    expect(page.highWater.value).toBe('1500');
  });

  it('advances its watermark in change order and sends a deleted grant as a delete', async () => {
    const domain = new ModelConfigSyncDomain(query, { placeholder: sqlite() });
    const scope = scopeFor('u1', 'model-config');
    const authorization: SyncAuthorizationSnapshot = {
      generation: '0',
      projection: domain.projectionGeneration
    };
    const first = await domain.incremental(scope, {
      cursor: cursorFor(scope, authorization, '1000', '1000|m-platform', undefined, 1000),
      limit: 1,
      authorization
    });
    expect(first.changes.map((change) => [change.resourceId, change.kind, change.version])).toEqual(
      [['m-mine', 'upsert', 'u1200']]
    );
    const second = await domain.incremental(scope, {
      cursor: first.nextCursor,
      limit: 10,
      authorization
    });
    expect(
      second.changes.map((change) => [change.resourceId, change.kind, change.version])
    ).toEqual([['g1', 'delete', 'u1500']]);
    const third = await domain.incremental(scope, {
      cursor: second.nextCursor,
      limit: 10,
      authorization
    });
    expect(third.changes).toEqual([]);
  });
});

describe('DocumentSyncDomain', () => {
  const authorizationFor = (domain: DocumentSyncDomain): SyncAuthorizationSnapshot => ({
    generation: '0',
    projection: domain.projectionGeneration
  });

  it('projects the latest revision per owner and never another owner’s document', async () => {
    const domain = new DocumentSyncDomain(query, { placeholder: sqlite() });
    const authorization = authorizationFor(domain);
    const page = await domain.snapshot(scopeFor('u1', 'document'), {
      cursor: null,
      limit: 10,
      authorization
    });
    expect(page.items.map((item) => [item.id, item.version])).toEqual([
      ['d2', 1],
      ['d1', 2]
    ]);
    expect(page.items.every((item) => item.ownerUserId === 'u1')).toBe(true);
    expect(page.highWater.value).toBe('3000');
  });

  it('freezes the projection as of the watermark instead of dropping updated documents', async () => {
    const domain = new DocumentSyncDomain(query, { placeholder: sqlite() });
    const authorization = authorizationFor(domain);
    const page = await domain.snapshot(scopeFor('u1', 'document'), {
      cursor: null,
      limit: 10,
      authorization,
      highWater: { value: '2000', committedAt: '' }
    });
    // d1's v2 landed after the watermark; the frozen view keeps v1 rather
    // than omitting the document entirely.
    expect(page.items.map((item) => [item.id, item.version])).toEqual([
      ['d1', 1],
      ['d2', 1]
    ]);
  });

  it('reports a new revision as an upsert after the baseline position', async () => {
    const domain = new DocumentSyncDomain(query, { placeholder: sqlite() });
    const scope = scopeFor('u1', 'document');
    const authorization = authorizationFor(domain);
    const baseline = cursorFor(scope, authorization, '1000', '1000|d1|1', undefined, 1000);
    const page = await domain.incremental(scope, {
      cursor: baseline,
      limit: 10,
      authorization
    });
    expect(page.changes.map((change) => [change.resourceId, change.version])).toEqual([
      ['d2', 'r1'],
      ['d1', 'r2']
    ]);
    expect(page.changes.every((change) => change.kind === 'upsert')).toBe(true);
  });

  it('refuses a non-user principal rather than widening to a tenant view', async () => {
    const domain = new DocumentSyncDomain(query, { placeholder: sqlite() });
    const authorization = authorizationFor(domain);
    await expect(
      domain.snapshot(
        {
          tenantId: 't1',
          principal: { type: 'agent', id: 'agent' },
          resourceKind: 'document',
          resourceId: ''
        },
        { cursor: null, limit: 10, authorization }
      )
    ).rejects.toMatchObject({ code: 'sync_scope_mismatch' });
  });
});

describe('MemorySyncDomain', () => {
  const visible =
    (scopes: readonly { kind: 'personal' | 'team'; id: string }[]) =>
    async (): Promise<readonly { kind: 'personal' | 'team'; id: string }[]> =>
      scopes;
  const scope = scopeFor('u1', 'memory');

  it('projects only the scopes the memory authority granted', async () => {
    const domain = new MemorySyncDomain(query, {
      placeholder: sqlite(),
      visibleScopes: visible([
        { kind: 'personal', id: 'u1' },
        { kind: 'team', id: 'team-1' }
      ])
    });
    const authorization: SyncAuthorizationSnapshot = {
      generation: '0',
      projection: domain.projectionGeneration
    };
    const page = await domain.snapshot(scope, { cursor: null, limit: 10, authorization });
    expect(page.items.map((item) => [item.id, item.deleted])).toEqual([
      ['m1', false],
      ['m3', false],
      ['m2', true]
    ]);
    expect(page.items.every((item) => item.tenantId === 't1')).toBe(true);
    expect(page.highWater.value).toBe('1500');
  });

  it('delivers a soft-deleted record as a delete change', async () => {
    const domain = new MemorySyncDomain(query, {
      placeholder: sqlite(),
      visibleScopes: visible([{ kind: 'personal', id: 'u1' }])
    });
    const authorization: SyncAuthorizationSnapshot = {
      generation: '0',
      projection: domain.projectionGeneration
    };
    const baseline = cursorFor(scope, authorization, '1000', '1000|m1', undefined, 1000);
    const page = await domain.incremental(scope, { cursor: baseline, limit: 10, authorization });
    expect(page.changes.map((change) => [change.resourceId, change.kind])).toEqual([
      ['m2', 'delete']
    ]);
  });

  it('answers an empty grant with an empty page, never a tenant-wide read', async () => {
    const domain = new MemorySyncDomain(query, {
      placeholder: sqlite(),
      visibleScopes: visible([])
    });
    const authorization: SyncAuthorizationSnapshot = {
      generation: '0',
      projection: domain.projectionGeneration
    };
    const page = await domain.snapshot(scope, { cursor: null, limit: 10, authorization });
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
    expect(page.highWater.value).toBe('0');
  });
});
