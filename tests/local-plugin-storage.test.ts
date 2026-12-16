import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SqliteDocumentStore, documentDigest } from '@keeco/document';
import {
  openSqliteInteractionStore,
  ResourceManager,
  LeaseManager
} from '@keeco/interaction-runtime';
import { DeterministicProvider } from './interaction/helpers/deterministic.js';
import { makeSpec, testScope } from './interaction/helpers/fixtures.js';

describe('local plugin durable owners', () => {
  let db: SqliteDatabase, root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'keeco-local-plugin-store-'));
    db = await SqliteDatabase.open(join(root, 'store.sqlite'));
    await ensureTestLocalOwner(db);
  });
  afterEach(async () => {
    await db?.close();
    await rm(root, { recursive: true, force: true });
  });
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  async function document() {
    const store = new SqliteDocumentStore(db);
    await store.initialize();
    const id = newEntityId();
    const content = Buffer.from('资料初版');
    const revision = {
      id,
      version: 1,
      content,
      digest: documentDigest(content),
      format: 'text' as const,
      sourceName: '资料.txt'
    };
    const receipt = { key: 'create', digest: documentDigest(content), response: { created: id } };
    await store.commitBatch(actor, id, { expectedVersion: 0, revision, proposals: [], receipt });
    return { store, id, revision, receipt };
  }
  it('persists scoped document bytes, history, receipts and identity aliases after reopening', async () => {
    const { store, id, revision, receipt } = await document();
    const alias = await store.resolveIdentity(actor, documentDigest(Buffer.from('alias')), id);
    expect(alias).toBe(id);
    const next = Buffer.from('资料第二版');
    await store.commitBatch(actor, id, {
      expectedVersion: 1,
      revision: { ...revision, version: 2, content: next, digest: documentDigest(next) },
      proposals: [],
      receipt: { ...receipt, key: 'update' }
    });
    await db.close();
    db = await SqliteDatabase.open(join(root, 'store.sqlite'));
    const reopened = new SqliteDocumentStore(db);
    await reopened.initialize();
    expect(Buffer.from((await reopened.readDocument(actor, id, 0)).content).toString()).toBe(
      '资料第二版'
    );
    expect(Buffer.from((await reopened.readDocument(actor, id, 1)).content).toString()).toBe(
      '资料初版'
    );
    expect(await reopened.readReceipt(actor, id, 'create')).toEqual(receipt);
    expect(
      await reopened.resolveIdentity(actor, documentDigest(Buffer.from('alias')), newEntityId())
    ).toBe(id);
    await expect(
      reopened.readDocument({ ...actor, userId: newEntityId() }, id, 0)
    ).rejects.toMatchObject({ code: 'document_not_found' });
  });
  it('rolls back a failing document transaction and does not write its receipt', async () => {
    const { store, id, revision } = await document();
    await expect(
      store.transact(actor, id, 'failed', documentDigest(Buffer.from('failed')), async (tx) => {
        await tx.commit({ ...revision, version: 2 });
        throw new Error('failed callback');
      })
    ).rejects.toThrow('failed callback');
    expect((await store.readDocument(actor, id, 0)).version).toBe(1);
    await expect(store.readReceipt(actor, id, 'failed')).rejects.toMatchObject({
      code: 'document_not_found'
    });
  });
  it('serializes competing document writers and rejects the stale version', async () => {
    const { store, id, revision, receipt } = await document();
    const second = new SqliteDocumentStore(db);
    const results = await Promise.allSettled(
      [store, second].map((s, i) =>
        s.commitBatch(actor, id, {
          expectedVersion: 1,
          revision: { ...revision, version: 2 },
          proposals: [],
          receipt: { ...receipt, key: `write-${i}` }
        })
      )
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await store.readDocument(actor, id, 0)).version).toBe(2);
  });
  it('persists browser control epochs and keeps exclusive leases across adapters', async () => {
    const store = await openSqliteInteractionStore(db);
    const provider = new DeterministicProvider();
    const resources = new ResourceManager({ store, provider });
    const provision = await resources.provision({
      scope: testScope(),
      ownerSubjectId: newEntityId(),
      spec: makeSpec(),
      exclusivityKey: null
    });
    if (provision.status !== 'ready') throw new Error('provision failed');
    const other = await openSqliteInteractionStore(db);
    const sessionId = newEntityId();
    await store.associateSessionResource({
      sessionId,
      resourceId: provision.resource.id,
      ownerSubjectId: provision.resource.ownerSubjectId,
      now: new Date()
    });
    expect(
      await other.listResourceSessions(provision.resource.ownerSubjectId, provision.resource.id)
    ).toEqual([sessionId]);
    expect(await other.listResourceSessions(newEntityId(), provision.resource.id)).toEqual([]);
    const first = new LeaseManager({ store });
    const second = new LeaseManager({ store: other });
    const results = await Promise.all(
      [first, second].map((m) =>
        m.acquire({
          resourceId: provision.resource.id,
          holder: { kind: 'run', runId: newEntityId() },
          ttlMs: 60000
        })
      )
    );
    expect(results.filter((r) => !('refused' in r))).toHaveLength(1);
    const before = (await store.getResource(provision.resource.id))!.fence;
    await store.writeTombstone({
      tombstoneId: newEntityId(),
      resourceId: provision.resource.id,
      reason: 'revoke',
      now: new Date()
    });
    await db.close();
    db = await SqliteDatabase.open(join(root, 'store.sqlite'));
    const reopened = await openSqliteInteractionStore(db);
    expect((await reopened.getResource(provision.resource.id))!.fence).toBe(before + 1n);
    expect(await reopened.listTombstones({ resourceId: provision.resource.id })).toHaveLength(1);
    expect((await reopened.currentActivation(provision.resource.id))!.id).toBe(
      provision.activation.id
    );
  });
  it('does not expire a desktop lease that was renewed during an expiry check', async () => {
    const store = await openSqliteInteractionStore(db);
    const resources = new ResourceManager({ store, provider: new DeterministicProvider() });
    const spec = makeSpec({ kind: 'computer', launchMode: 'attach' });
    const subjectId = newEntityId();
    await resources.provision({
      scope: testScope(),
      ownerSubjectId: subjectId,
      spec,
      exclusivityKey: null
    });
    const leases = new LeaseManager({ store });
    const result = await leases.takeover({ resourceId: spec.resourceId, subjectId, ttlMs: 10000 });
    if (result.status !== 'granted') throw Error('takeover failed');
    const { id, fence, deadlineAt } = result.lease;
    await leases.renew({ leaseId: id, expectedFence: fence, ttlMs: 60000 });
    const now = new Date(Date.now() + 65000);
    expect(
      await store.expireLease({ leaseId: id, now, expectedDeadlineAt: deadlineAt })
    ).toBeNull();
    const renewed = await store.getLease(id);
    expect(renewed?.status).toBe('active');
    expect(
      await store.expireLease({ leaseId: id, now, expectedDeadlineAt: renewed!.deadlineAt })
    ).toMatchObject({ status: 'expired' });
  });
  it("sees another adapter's committed control epoch on the next read", async () => {
    const store = await openSqliteInteractionStore(db);
    const other = await openSqliteInteractionStore(db);
    const resources = new ResourceManager({ store, provider: new DeterministicProvider() });
    const provision = await resources.provision({
      scope: testScope(),
      ownerSubjectId: newEntityId(),
      spec: makeSpec(),
      exclusivityKey: null
    });
    if (provision.status !== 'ready') throw new Error('provision failed');
    const id = provision.resource.id;
    const before = (await store.getResource(id))!.fence;
    await other.writeTombstone({
      tombstoneId: newEntityId(),
      resourceId: id,
      reason: 'revoked-elsewhere',
      now: new Date()
    });
    expect((await store.getResource(id))!.fence).toBe(before + 1n);
  });

  it('persists owner-scoped session resource association without leaking to another account', async () => {
    const store = await openSqliteInteractionStore(db);
    const owner = newEntityId(),
      sessionId = newEntityId();
    const spec = makeSpec();
    await store.openResource({
      resourceId: spec.resourceId,
      scope: testScope(),
      ownerSubjectId: owner,
      nodeId: spec.nodeId,
      kind: 'browser',
      exclusivityKey: null,
      launchSpec: spec,
      now: new Date()
    });
    await store.associateSessionResource({
      sessionId,
      resourceId: spec.resourceId,
      ownerSubjectId: owner,
      now: new Date()
    });
    const next = await openSqliteInteractionStore(db);
    expect(await next.listSessionResources({ sessionId, ownerSubjectId: owner })).toHaveLength(1);
    expect(await next.listSessionResources({ sessionId, ownerSubjectId: newEntityId() })).toEqual(
      []
    );
  });
});
