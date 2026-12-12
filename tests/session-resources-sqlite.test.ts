import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  SessionDelivery,
  openSqliteSessionResourceStore,
  type SqlSessionResourceStore,
  openSqliteSessionStore
} from '@keeco/session';

/**
 * Desktop resource/surface/delivery store. Relations live here and
 * bytes never do: a link is an immutable (resourceId, versionRef, sourceRef)
 * fact, unbinding stamps `unlinked_at` without rewriting it, validation is
 * per fixed version, and a superseded dependency flips verified dependents to
 * `stale` (a re-check need, never a deletion). Delivery manifests pin
 * immutable versions, execute each (manifest, target) at most once, and keep
 * an `unknown` outcome replaceable while a proven one stands.
 */

const T0 = new Date('2026-10-18T00:00:00.000Z');
const after = (ms: number) => new Date(T0.getTime() + ms);
const tenant = { tenantId: 'tenant-a' };
const otherTenant = { tenantId: 'tenant-b' };

let directory: string;
let database: SqliteDatabase;
let store: SqlSessionResourceStore;

const link = (overrides: Partial<Parameters<SqlSessionResourceStore['insertLink']>[1]> = {}) =>
  store.insertLink(tenant, {
    sessionId: 's1',
    linkId: `link-${Math.random().toString(36).slice(2)}`,
    relation: 'working_set',
    resourceId: 'artifact-1',
    versionRef: 'v1',
    sourceRef: 'input-1',
    audience: 'members',
    now: T0,
    ...overrides
  });

const items = [{ resourceId: 'artifact-1', versionRef: 'v1', digest: 'a'.repeat(64) }];
const targets = [
  { targetId: 'email-1', kind: 'email' as const, destination: 'a@example.com' },
  { targetId: 'export-1', kind: 'export' as const, destination: '/tmp/out.zip' }
];

const manifest = (
  overrides: Partial<Parameters<SqlSessionResourceStore['insertManifest']>[0]> = {}
) =>
  store.insertManifest({
    manifestId: 'm1',
    tenantId: 'tenant-a',
    sessionId: 's1',
    items,
    targets,
    now: T0,
    ...overrides
  });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'keeco-session-resources-'));
  database = await SqliteDatabase.open(join(directory, 'owner.db'));
  store = await openSqliteSessionResourceStore(database);
});

afterEach(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

describe('resource links', () => {
  it('links once per identity and returns the stored row on a duplicate', async () => {
    const first = await link({ linkId: 'l1' });
    expect(first.outcome).toBe('linked');
    expect(first.link).toMatchObject({
      linkId: 'l1',
      sessionId: 's1',
      relation: 'working_set',
      resourceId: 'artifact-1',
      versionRef: 'v1',
      sourceRef: 'input-1',
      audience: 'members',
      linkedAt: T0.toISOString(),
      unlinkedAt: null
    });

    const duplicate = await link({ linkId: 'l2', now: after(5000) });
    expect(duplicate.outcome).toBe('duplicate');
    // The unique identity, not the caller's new linkId/time, is the fact.
    expect(duplicate.link.linkId).toBe('l1');
    expect(duplicate.link.linkedAt).toBe(T0.toISOString());
    expect(await store.listLinks(tenant, 's1')).toHaveLength(1);
  });

  it('keeps history when a link is unbound and never rewrites it', async () => {
    const { link: created } = await link({ linkId: 'l1' });
    const unlinked = await store.unlinkLink(tenant, 's1', created.linkId, after(1000));
    expect(unlinked?.unlinkedAt).toBe(after(1000).toISOString());
    expect(await store.unlinkLink(tenant, 's1', created.linkId, after(2000))).toBeNull();

    const all = await store.listLinks(tenant, 's1');
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      versionRef: 'v1',
      linkedAt: T0.toISOString(),
      unlinkedAt: after(1000).toISOString()
    });
    expect(await store.listLinks(tenant, 's1', { activeOnly: true })).toEqual([]);
  });

  it('filters by relation and scopes both reads and writes by tenant', async () => {
    await link({ linkId: 'l1', relation: 'working_set' });
    await link({ linkId: 'l2', relation: 'artifact_delivery', sourceRef: 'step-1' });
    expect(
      (await store.listLinks(tenant, 's1', { relation: 'artifact_delivery' })).map(
        (row) => row.linkId
      )
    ).toEqual(['l2']);
    expect(await store.listLinks(otherTenant, 's1')).toEqual([]);
    expect(await store.unlinkLink(otherTenant, 's1', 'l1', after(1000))).toBeNull();
  });

  it('answers the retention probe only for active links in that tenant', async () => {
    const { link: created } = await link({ linkId: 'l1', resourceId: 'artifact-1' });
    expect(await store.isResourceLinked('tenant-a', ['artifact-1'])).toBe(true);
    expect(await store.isResourceLinked('tenant-a', ['artifact-1', 'artifact-1'])).toBe(true);
    expect(await store.isResourceLinked('tenant-a', ['artifact-2'])).toBe(false);
    expect(await store.isResourceLinked('tenant-b', ['artifact-1'])).toBe(false);
    expect(await store.isResourceLinked('tenant-a', [])).toBe(false);

    await store.unlinkLink(tenant, 's1', created.linkId, after(1000));
    expect(await store.isResourceLinked('tenant-a', ['artifact-1'])).toBe(false);
  });
});

describe('validation state', () => {
  it('records per fixed version and scopes reads by tenant', async () => {
    await store.upsertValidation({
      tenantId: 'tenant-a',
      sessionId: 's1',
      resourceId: 'artifact-1',
      versionRef: 'v1',
      state: 'verified',
      validatedAgainst: [{ toContentRef: 'artifact-2@v3', digest: 'b'.repeat(64) }],
      validatedBy: 'verifier',
      now: T0
    });
    expect(await store.getValidation(tenant, 's1', 'artifact-1', 'v1')).toEqual({
      state: 'verified',
      validatedAgainst: [{ toContentRef: 'artifact-2@v3', digest: 'b'.repeat(64) }]
    });
    expect(await store.getValidation(otherTenant, 's1', 'artifact-1', 'v1')).toBeNull();
    // A different version has its own state.
    expect(await store.getValidation(tenant, 's1', 'artifact-1', 'v2')).toBeNull();
  });

  it('stales only verified rows whose dependency snapshot names the ref', async () => {
    const base = {
      tenantId: 'tenant-a',
      sessionId: 's1',
      validatedBy: 'verifier',
      now: T0
    };
    await store.upsertValidation({
      ...base,
      resourceId: 'artifact-1',
      versionRef: 'v1',
      state: 'verified',
      validatedAgainst: [{ toContentRef: 'dep@v1', digest: 'c'.repeat(64) }]
    });
    await store.upsertValidation({
      ...base,
      resourceId: 'artifact-2',
      versionRef: 'v1',
      state: 'verified',
      validatedAgainst: [{ toContentRef: 'other@v1', digest: 'd'.repeat(64) }]
    });
    await store.upsertValidation({
      ...base,
      resourceId: 'artifact-3',
      versionRef: 'v1',
      state: 'failed',
      validatedAgainst: [{ toContentRef: 'dep@v1', digest: 'e'.repeat(64) }]
    });
    // A substring is not a member: `dep@v10` must not match `dep@v1`.
    await store.upsertValidation({
      ...base,
      resourceId: 'artifact-4',
      versionRef: 'v1',
      state: 'verified',
      validatedAgainst: [{ toContentRef: 'dep@v10', digest: 'f'.repeat(64) }]
    });

    expect(await store.staleDependents(tenant, 's1', 'dep@v1', after(1000))).toBe(1);
    expect((await store.getValidation(tenant, 's1', 'artifact-1', 'v1'))?.state).toBe('stale');
    expect((await store.getValidation(tenant, 's1', 'artifact-2', 'v1'))?.state).toBe('verified');
    expect((await store.getValidation(tenant, 's1', 'artifact-3', 'v1'))?.state).toBe('failed');
    expect((await store.getValidation(tenant, 's1', 'artifact-4', 'v1'))?.state).toBe('verified');
    // Idempotent: a stale row is not re-counted.
    expect(await store.staleDependents(tenant, 's1', 'dep@v1', after(2000))).toBe(0);
  });
});

describe('delivery manifests', () => {
  it('pins an immutable identity and accepts a canonical re-insert', async () => {
    const first = await manifest();
    expect(first).toMatchObject({
      manifestId: 'm1',
      sessionId: 's1',
      status: 'draft',
      approvedBy: null,
      receipts: []
    });
    // Same content, different key order: canonical identity, not byte order.
    const canonicalAgain = await store.insertManifest({
      manifestId: 'm1',
      tenantId: 'tenant-a',
      sessionId: 's1',
      items: [{ digest: items[0]!.digest, versionRef: 'v1', resourceId: 'artifact-1' }],
      targets,
      now: after(1000)
    });
    expect(canonicalAgain.manifestId).toBe('m1');

    await expect(
      manifest({
        items: [{ resourceId: 'artifact-1', versionRef: 'v2', digest: 'g'.repeat(64) }]
      })
    ).rejects.toThrow('manifest_identity_conflict');
  });

  it('approves only a draft and executes each target at most once', async () => {
    await manifest();
    const approved = await store.setApproval({
      scope: tenant,
      manifestId: 'm1',
      approvedBy: 'user-1',
      now: after(1000)
    });
    expect(approved).toMatchObject({ status: 'approved', approvedBy: 'user-1' });
    expect(
      await store.setApproval({
        scope: tenant,
        manifestId: 'm1',
        approvedBy: 'user-2',
        now: after(2000)
      })
    ).toBeNull();

    expect(await store.claimTarget({ scope: tenant, manifestId: 'm1', targetId: 'email-1' })).toBe(
      true
    );
    expect(await store.claimTarget({ scope: tenant, manifestId: 'm1', targetId: 'email-1' })).toBe(
      false
    );
    expect(await store.claimTarget({ scope: tenant, manifestId: 'm1', targetId: 'export-1' })).toBe(
      true
    );
    expect(await store.getManifest(tenant, 'm1')).toMatchObject({ status: 'executing' });
    expect(await store.pendingTargets(10)).toEqual([
      { tenantId: 'tenant-a', manifestId: 'm1', targetId: 'email-1' },
      { tenantId: 'tenant-a', manifestId: 'm1', targetId: 'export-1' }
    ]);
  });

  it('settles receipts per target and keeps an unknown replaceable', async () => {
    await manifest();
    await store.claimTarget({ scope: tenant, manifestId: 'm1', targetId: 'email-1' });
    await store.claimTarget({ scope: tenant, manifestId: 'm1', targetId: 'export-1' });

    const unknown = await store.appendReceipt({
      scope: tenant,
      manifestId: 'm1',
      receipt: { targetId: 'email-1', outcome: 'unknown', evidenceRef: 'timeout' },
      now: after(1000)
    });
    expect(unknown.status).toBe('executing');
    expect(unknown.receipts).toEqual([
      { targetId: 'email-1', outcome: 'unknown', evidenceRef: 'timeout' }
    ]);
    // An unknown still needs a proven outcome.
    expect(await store.pendingTargets(10)).toContainEqual({
      tenantId: 'tenant-a',
      manifestId: 'm1',
      targetId: 'email-1'
    });

    const proven = await store.appendReceipt({
      scope: tenant,
      manifestId: 'm1',
      receipt: { targetId: 'email-1', outcome: 'succeeded', externalKey: 'msg-1' },
      now: after(2000)
    });
    expect(proven.receipts).toEqual([
      { targetId: 'email-1', outcome: 'succeeded', externalKey: 'msg-1' }
    ]);
    // A proven receipt is final; an unknown may not overwrite it.
    const replay = await store.appendReceipt({
      scope: tenant,
      manifestId: 'm1',
      receipt: { targetId: 'email-1', outcome: 'unknown' },
      now: after(3000)
    });
    expect(replay.receipts).toEqual(proven.receipts);

    const failed = await store.appendReceipt({
      scope: tenant,
      manifestId: 'm1',
      receipt: { targetId: 'export-1', outcome: 'failed', evidenceRef: 'disk-full' },
      now: after(4000)
    });
    expect(failed).toMatchObject({ status: 'failed' });
    // The standalone resource store has receipts, but the session event log has not opened.
    expect(await store.pendingTargets(10)).toEqual([
      { tenantId: tenant.tenantId, manifestId: 'm1', targetId: 'email-1' },
      { tenantId: tenant.tenantId, manifestId: 'm1', targetId: 'export-1' }
    ]);
    const sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      ...tenant,
      sessionId: 's1',
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: 'test-owner',
      title: 'recovery',
      now: T0
    });
    const recovery = new SessionDelivery({
      store: sessions,
      deliveries: store,
      authority: {
        describe: async () => null,
        read: async () => {
          throw Error('no attachments');
        }
      }
    });
    await recovery.recoverPending(10);
    expect(await store.pendingTargets(10)).toEqual([]);
  });

  it('reports a partial manifest when the settled target is unknown', async () => {
    await manifest();
    await store.claimTarget({ scope: tenant, manifestId: 'm1', targetId: 'email-1' });
    await store.claimTarget({ scope: tenant, manifestId: 'm1', targetId: 'export-1' });
    await store.appendReceipt({
      scope: tenant,
      manifestId: 'm1',
      receipt: { targetId: 'email-1', outcome: 'succeeded' },
      now: after(1000)
    });
    const partial = await store.appendReceipt({
      scope: tenant,
      manifestId: 'm1',
      receipt: { targetId: 'export-1', outcome: 'unknown' },
      now: after(2000)
    });
    expect(partial).toMatchObject({ status: 'partial' });
  });

  it('never executes a manifest that replicated from cloud authority', async () => {
    await manifest();
    await database.query(
      "UPDATE session_delivery_manifests SET execution_scope='cloud' WHERE id='m1'"
    );
    expect(await store.canExecuteManifest(tenant, 'm1')).toBe(false);
    expect(await store.canExecuteManifest(otherTenant, 'm1')).toBe(false);
    expect(await store.claimTarget({ scope: tenant, manifestId: 'm1', targetId: 'email-1' })).toBe(
      false
    );
    expect(await store.pendingTargets(10)).toEqual([]);
  });
});

describe('legacy schema', () => {
  it('keeps links, validations and manifests written with epoch instants', async () => {
    const legacy = await SqliteDatabase.open(join(directory, 'legacy.db'));
    try {
      await legacy.migrate('session-resources', 1, [
        {
          sql: `CREATE TABLE IF NOT EXISTS session_resource_links (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          relation TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version_ref TEXT NOT NULL,
          source_ref TEXT NOT NULL,
          audience TEXT NOT NULL,
          source_input_seq INTEGER,
          answering_input_seq INTEGER,
          linked_at INTEGER NOT NULL,
          unlinked_at INTEGER,
          UNIQUE (session_id, relation, resource_id, version_ref, source_ref))`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS artifact_validations (
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version_ref TEXT NOT NULL,
          state TEXT NOT NULL,
          validated_against TEXT NOT NULL DEFAULT '[]',
          failure TEXT,
          validated_by TEXT NOT NULL,
          validated_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, resource_id, version_ref))`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS session_delivery_manifests (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          items TEXT NOT NULL,
          targets TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft',
          receipts TEXT NOT NULL DEFAULT '[]',
          executing_targets TEXT NOT NULL DEFAULT '[]',
          execution_scope TEXT NOT NULL DEFAULT 'local',
          source_input_seq INTEGER,
          answering_input_seq INTEGER,
          approved_by TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL)`
        },
        {
          sql: 'CREATE INDEX IF NOT EXISTS session_resource_links_scope_idx ON session_resource_links(tenant_id,session_id,linked_at)'
        }
      ]);
      const linked = Date.parse('2026-01-02T03:04:05.678Z');
      await legacy.query(
        `INSERT INTO session_resource_links
          (id,tenant_id,session_id,relation,resource_id,version_ref,source_ref,audience,source_input_seq,linked_at,unlinked_at)
          VALUES ('l1','tenant-a','s1','working_set','artifact-1','v1','input-1','members',3,?,?)`,
        [linked, linked + 1000]
      );
      await legacy.query(
        `INSERT INTO artifact_validations
          (tenant_id,session_id,resource_id,version_ref,state,validated_against,validated_by,validated_at)
          VALUES ('tenant-a','s1','artifact-1','v1','verified',?, 'verifier', ?)`,
        [JSON.stringify([{ toContentRef: 'dep@v1', digest: 'a' }]), linked]
      );
      await legacy.query(
        `INSERT INTO session_delivery_manifests
          (id,tenant_id,session_id,items,targets,status,receipts,executing_targets,execution_scope,created_at,updated_at)
          VALUES ('m1','tenant-a','s1',?,?,'executing',?,?,'local',?,?),
                 ('m2','tenant-a','s1','[]','[]','executing','[]','["t"]','cloud',?,?)`,
        [
          JSON.stringify(items),
          JSON.stringify(targets),
          JSON.stringify([{ targetId: 'email-1', outcome: 'succeeded' }]),
          JSON.stringify(['email-1', 'export-1']),
          linked,
          linked,
          linked,
          linked
        ]
      );
      for (let open = 0; open < 2; open += 1) {
        const reopened = await openSqliteSessionResourceStore(legacy);
        expect(await reopened.listLinks(tenant, 's1')).toEqual([
          expect.objectContaining({
            linkId: 'l1',
            sourceInputSeq: 3,
            linkedAt: '2026-01-02T03:04:05.678Z',
            unlinkedAt: '2026-01-02T03:04:06.678Z'
          })
        ]);
        expect(await reopened.canExecuteManifest(tenant, 'm1')).toBe(true);
        expect(await reopened.canExecuteManifest(tenant, 'm2')).toBe(false);
        expect(await reopened.pendingTargets(10)).toEqual([
          { tenantId: 'tenant-a', manifestId: 'm1', targetId: 'email-1' },
          { tenantId: 'tenant-a', manifestId: 'm1', targetId: 'export-1' }
        ]);
        expect(
          await reopened.claimTarget({ scope: tenant, manifestId: 'm1', targetId: 'email-1' })
        ).toBe(false);
        expect(await reopened.getManifest(tenant, 'm1')).toMatchObject({
          receipts: [{ targetId: 'email-1', outcome: 'succeeded' }]
        });
      }
      const reopened = await openSqliteSessionResourceStore(legacy);
      expect(await reopened.staleDependents(tenant, 's1', 'dep@v1', after(1000))).toBe(1);
      expect(
        (await legacy.query('SELECT created_at FROM session_delivery_manifests WHERE id=?', ['m1']))
          .rows[0]?.['created_at']
      ).toBe('2026-01-02T03:04:05.678Z');
    } finally {
      await legacy.close();
    }
  });
});
