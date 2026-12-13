import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyIdentitySqliteMigrations } from '@keeco/identity/portable';
import { SqliteDatabase } from '@keeco/storage';
import { migrateSqliteModelCatalog } from '@keeco/model-gateway';
import {
  ExitFactsError,
  SqlCloudExitFacts,
  SqlExitResourceAuthority,
  openSqliteHandoffStore,
  type SqlHandoffStore,
  cloudDocumentPresence,
  cloudModelResources,
  deriveExitAuthority,
  type HandoffRecord
} from '@keeco/session';

/**
 * Cloud-exit resource enumeration and authority derivation (source only;
 * executed by A05 in the isolated gate). A03 enumerates its own domains and
 * states where authority lives; governance and running work are other
 * authorities' facts.
 */

let dir: string;
let db: SqliteDatabase;
let handoffs: SqlHandoffStore;

const query = (sql: string, params: readonly (string | number | null)[]) =>
  db.query(sql, [...params]).then((result) => result.rows as Record<string, unknown>[]);

const record = (overrides: Partial<HandoffRecord>): HandoffRecord => ({
  transferId: 'h1',
  tenantId: 't1',
  resourceKind: 'session',
  resourceId: 's1',
  source: { nodeId: 'cloud', epoch: 0 },
  target: { nodeId: 'device', epoch: 0 },
  epoch: 1,
  phase: 'target-active',
  revision: 1,
  createdAt: '2026-10-17T00:00:00.000Z',
  updatedAt: '2026-10-17T00:00:00.000Z',
  freezingSince: null,
  finalCursor: null,
  finalRevision: null,
  manifest: null,
  snapshotDigest: null,
  prepared: null,
  sealed: null,
  activation: null,
  aborted: null,
  supersededBy: null,
  ...overrides
});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-exit-resources-'));
  db = await SqliteDatabase.open(join(dir, 'exit.db'));
  await applyIdentitySqliteMigrations(db);
  await migrateSqliteModelCatalog(db);
  await db.transaction([
    {
      sql: `CREATE TABLE sessions (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, lifecycle TEXT NOT NULL,
        updated_at INTEGER NOT NULL)`
    },
    {
      sql: `CREATE TABLE artifacts (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL,
        size_bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
    },
    {
      // Cloud-only domain: registered on the server (migration 0026) but never
      // enumerated by the exit plan; one row per document VERSION.
      sql: `CREATE TABLE document_revisions (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, owner_user_id, document_id, version))`
    }
  ]);
  await db.transaction([
    {
      sql: `INSERT INTO sessions VALUES
        ('s1','t1','open',1000),
        ('s2','t1','tombstoned',1200),
        ('s9','t2','open',1000),
        ('s10','t2','open',1100)`
    },
    {
      sql: `INSERT INTO artifacts VALUES
        ('a1','t1','available',7,1000),
        ('a2','t1','deleted',9,1100)`
    },
    {
      sql: `INSERT INTO models (id,tenant_id,provider_id,model_id,upstream_model_id,status,deleted,
          created_at,updated_at) VALUES
        ('m1','t1','p1','one','one','enabled',0,'1970-01-01T00:00:01.000Z','1970-01-01T00:00:01.000Z'),
        ('m2','t1','p1','two','two','enabled',1,'1970-01-01T00:00:01.100Z','1970-01-01T00:00:01.100Z')`
    },
    {
      // t1: two distinct documents, one of them with two versions and the SAME
      // id under a different owner (the false-merge risk the ruling names).
      sql: `INSERT INTO document_revisions VALUES
        ('t1','u1','d1',1),
        ('t1','u1','d1',2),
        ('t1','u2','d1',1),
        ('t2','u1','d9',1)`
    }
  ]);
  handoffs = await openSqliteHandoffStore(db);
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('deriveExitAuthority', () => {
  it('treats a sealed chain as local and an in-flight chain as shared', () => {
    expect(deriveExitAuthority([])).toBe('cloud');
    expect(deriveExitAuthority([], 'local')).toBe('local');
    expect(deriveExitAuthority([record({ phase: 'target-active' })])).toBe('local');
    expect(deriveExitAuthority([record({ phase: 'completed' })])).toBe('local');
    expect(deriveExitAuthority([record({ phase: 'target-prepared' })])).toBe('shared');
    expect(deriveExitAuthority([record({ phase: 'source-sealed' })])).toBe('shared');
  });

  it('ignores aborted and superseded chains', () => {
    expect(
      deriveExitAuthority([
        record({ phase: 'target-active', aborted: { at: '2026-10-17T00:00:00.000Z', reason: 'x' } })
      ])
    ).toBe('cloud');
    expect(deriveExitAuthority([record({ phase: 'target-active', supersededBy: 'next' })])).toBe(
      'cloud'
    );
    // A superseded chain plus its live successor is decided by the successor.
    expect(
      deriveExitAuthority([
        record({ phase: 'target-active', supersededBy: 'next' }),
        record({ transferId: 'next', phase: 'target-prepared' })
      ])
    ).toBe('shared');
  });
});

describe('SqlExitResourceAuthority', () => {
  it('enumerates the A03 domains for one tenant and defaults to cloud authority', async () => {
    const facts = await new SqlExitResourceAuthority(query, handoffs, {
      placeholder: () => '?'
    }).listResources('t1');
    expect(facts).toEqual([
      { resourceKind: 'session', resourceId: 's1', authority: 'cloud' },
      { resourceKind: 'artifact', resourceId: 'a1', authority: 'cloud', sizeBytes: 7 },
      { resourceKind: 'model-config', resourceId: 'm1', authority: 'cloud' }
    ]);
  });

  it('takes the composition-supplied default for resources without a record', async () => {
    const facts = await new SqlExitResourceAuthority(query, handoffs, {
      placeholder: () => '?',
      defaultAuthority: 'local'
    }).listResources('t2');
    expect(facts.map((fact) => [fact.resourceId, fact.authority])).toEqual([
      ['s9', 'local'],
      ['s10', 'local']
    ]);
  });

  it('reflects a sealed handoff for exactly the resource it names', async () => {
    await handoffs.create(record({ transferId: 'sealed-s1', resourceId: 's1' }));
    await handoffs.create(
      record({
        transferId: 'in-flight-a1',
        resourceKind: 'artifact',
        resourceId: 'a1',
        phase: 'target-prepared'
      })
    );
    const facts = await new SqlExitResourceAuthority(query, handoffs, {
      placeholder: () => '?'
    }).listResources('t1');
    expect(facts.map((fact) => [fact.resourceId, fact.authority])).toEqual([
      ['s1', 'local'],
      ['a1', 'shared'],
      ['m1', 'cloud']
    ]);
  });

  it('throws instead of serving a truncated enumeration', async () => {
    await expect(
      new SqlExitResourceAuthority(query, handoffs, {
        placeholder: () => '?',
        limit: 1
      }).listResources('t2')
    ).rejects.toBeInstanceOf(ExitFactsError);
  });

  it('leaves running work for the ledger and honours a host-supplied model projection', async () => {
    const facts = await new SqlExitResourceAuthority(query, handoffs, {
      placeholder: () => '?',
      // A host with another catalog projection supplies its own SQL; here the
      // deleted rows stand in for "another projection".
      modelResources: (at) =>
        `SELECT id FROM models WHERE tenant_id=${at(1)} AND deleted=1 LIMIT ${at(2)}`
    }).listResources('t1');
    expect(facts.filter((fact) => fact.resourceKind === 'model-config')).toEqual([
      { resourceKind: 'model-config', resourceId: 'm2', authority: 'cloud' }
    ]);

    const withoutModels = await new SqlExitResourceAuthority(query, handoffs, {
      placeholder: () => '?',
      modelResources: false
    }).listResources('t1');
    expect(withoutModels.map((fact) => fact.resourceKind)).toEqual(['session', 'artifact']);
  });

  it('enumerates the cloud catalog union with one tenant bind per branch', async () => {
    const seen: { sql: string; params: readonly (string | number | null)[] }[] = [];
    const capture = async (sql: string, params: readonly (string | number | null)[]) => {
      seen.push({ sql, params });
      // Stand-in rows for the PG union: one non-deleted row per catalog table.
      return sql.includes('model_providers') ? [{ id: 'p1' }, { id: 'm1' }, { id: 'r1' }] : [];
    };
    const facts = await new SqlExitResourceAuthority(
      capture,
      handoffs,
      { modelResources: cloudModelResources } // default $n placeholders
    ).listResources('t1');
    expect(
      facts.filter((fact) => fact.resourceKind === 'model-config').map((fact) => fact.resourceId)
    ).toEqual(['p1', 'm1', 'r1']);

    const call = seen.find((entry) => entry.sql.includes('model_providers'));
    expect(call).toBeDefined();
    for (const table of ['model_providers', 'models', 'model_routes'])
      expect(call!.sql).toContain(`FROM ${table}`);
    expect(call!.sql).toContain('NOT deleted');
    // The scan still binds exactly (tenant, limit + 1) — repeated $1 indexes
    // are names, not positions.
    expect(call!.params).toEqual(['t1', 10_001]);
  });
});

describe('document boundary fact', () => {
  // A01 ruling 2026-10-18: the document domain stays out of the resource list
  // (composite identity would merge cross-owner ids), but the plan must carry
  // its tenant-level existence so review cannot read a deletion plan as a
  // complete inventory.
  it('reports unknown when no projection is supplied — never zero', async () => {
    const boundary = await new SqlExitResourceAuthority(query, handoffs, {
      placeholder: () => '?'
    }).documentBoundary('t1');
    expect(boundary).toEqual({
      domain: 'document',
      enumerated: false,
      authority: 'cloud',
      count: null,
      detail: expect.stringContaining('unknown, not zero')
    });
    expect(boundary.detail).toContain('must not be approved');
  });

  it('counts distinct documents per tenant through the cloud projection', async () => {
    const authority = new SqlExitResourceAuthority(query, handoffs, {
      placeholder: () => '?',
      documentPresence: cloudDocumentPresence
    });
    const t1 = await authority.documentBoundary('t1');
    // u1/d1 (two revisions) + u2/d1 — same document id under two owners is
    // two documents, and the count never collapses them.
    expect(t1.count).toBe(2);
    expect(t1.detail).toContain('2 cloud document(s)');
    expect(t1.detail).toContain('must not be approved');
    expect((await authority.documentBoundary('t2')).count).toBe(1);
    const empty = await authority.documentBoundary('t3');
    expect(empty.count).toBe(0);
    expect(empty.detail).not.toContain('must not be approved');
  });

  it('fails closed when the projection cannot produce a safe count', async () => {
    const broken = async () => [{ not_a_count: 1 }];
    await expect(
      new SqlExitResourceAuthority(broken, handoffs, {
        documentPresence: cloudDocumentPresence
      }).documentBoundary('t1')
    ).rejects.toBeInstanceOf(ExitFactsError);
  });
});

describe('SqlCloudExitFacts', () => {
  const policy = (governance: 'none' | 'restricted' | null) => ({
    tenantExitPolicy: async (_tenantId: string) => (governance === null ? null : { governance })
  });

  it('joins the tenant governance class and leaves running work to the facade', async () => {
    const facts = await new SqlCloudExitFacts(query, handoffs, {
      placeholder: () => '?',
      policy: policy('restricted'),
      runningWork: { runningWork: async () => 0 }
    }).listResources('t2');
    expect(facts).toEqual([
      { resourceKind: 'session', resourceId: 's9', authority: 'cloud', governance: 'restricted' },
      { resourceKind: 'session', resourceId: 's10', authority: 'cloud', governance: 'restricted' }
    ]);
    for (const fact of facts) expect('runningWork' in fact).toBe(false);
  });

  it('blocks the plan when the identity authority cannot classify the tenant', async () => {
    const failure = await new SqlCloudExitFacts(query, handoffs, {
      placeholder: () => '?',
      policy: policy(null),
      runningWork: { runningWork: async () => 0 }
    })
      .listResources('t2')
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ExitFactsError);
    expect((failure as ExitFactsError).code).toBe('exit_enumeration_unreadable');
  });

  it('passes running work through, preserving an unreadable null', async () => {
    const asked: string[] = [];
    const facts = new SqlCloudExitFacts(query, handoffs, {
      placeholder: () => '?',
      policy: policy('none'),
      runningWork: {
        runningWork: async (_tenantId, resourceKind, resourceId) => {
          asked.push(`${resourceKind}:${resourceId}`);
          return resourceId === 's9' ? null : 2;
        }
      }
    });
    expect(await facts.runningWork('t2', 'session', 's9')).toBeNull();
    expect(await facts.runningWork('t2', 'session', 's10')).toBe(2);
    expect(asked).toEqual(['session:s9', 'session:s10']);
  });

  it('passes the document boundary fact through the composite', async () => {
    const facts = new SqlCloudExitFacts(query, handoffs, {
      placeholder: () => '?',
      policy: policy('none'),
      runningWork: { runningWork: async () => 0 },
      documentPresence: cloudDocumentPresence
    });
    expect((await facts.documentBoundary('t1')).count).toBe(2);
  });
});
