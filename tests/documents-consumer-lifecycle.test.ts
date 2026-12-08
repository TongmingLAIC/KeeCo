import {
  SessionDelivery,
  openSqliteSessionResourceStore,
  openSqliteSessionStore
} from '@keeco/session';
import { SqliteDocumentStore, DocumentContentStore } from '@keeco/document';
import { FsObjectStore, sqliteEngine } from '@keeco/storage';
import { DocumentStoreRevisionSource } from '@keeco/execution-plane';
import { localSessionDeliveryAccess } from '../apps/api/src/local-session-delivery-access.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  ArtifactService,
  FsBlobStore,
  MaterialTransfer,
  ResumableMaterialTransfer,
  SqlArtifactMetaStore,
  openSqliteArtifactReferenceIndex,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { documentDigest, type DocumentConsumerGuard } from '@keeco/document';
import { LocalPeerSyncContent } from '../apps/api/src/local-peer-sync-content.js';
import { SessionResourceAuthority } from '../packages/execution-plane/src/session-resource-authority.js';
import { createArtifactExportChannel } from '../packages/plugins/src/modules/sessions/service/src/delivery-channels.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

function pause() {
  let entered!: () => void, resume!: () => void;
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return {
    reached,
    resume,
    wait: async () => {
      entered();
      await waiting;
    }
  };
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-document-lifecycle-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  const owner = await ensureTestLocalOwner(db);
  await db.query('CREATE TABLE test_access (allowed INTEGER NOT NULL)');
  await db.query('INSERT INTO test_access VALUES (1)');
  const validate = async () => {
    if ((await db.query('SELECT allowed FROM test_access')).rows[0]?.allowed !== 1)
      throw new Error('current_access_denied');
  };
  const guard: DocumentConsumerGuard = async (_actor, _operation, proof, work) => {
    await validate();
    await proof();
    const result = await db.withCommitGuard(
      [{ sql: 'SELECT allowed FROM test_access WHERE allowed=1', expectRows: 1 }],
      work
    );
    await proof();
    await validate();
    return result;
  };
  const meta = await openSqliteArtifactMetaStore(db);
  const blobs = new FsBlobStore(join(root, 'objects'));
  let now = Date.now();
  const artifacts = new ArtifactService(meta, blobs, () => new Date(now));
  const refs = await openSqliteArtifactReferenceIndex(db);
  const policy = { review: async () => ({ allowed: true, disposition: 'fixed-copy' as const }) };
  const transfers = new ResumableMaterialTransfer(
    db,
    join(root, 'staging'),
    new MaterialTransfer(artifacts, refs, policy)
  );
  await transfers.initialize();
  const putPort = {
    put: async (input: Parameters<ArtifactService['put']>[0]) => {
      const result = await artifacts.put(input);
      if (!result.record.digest) throw new Error('No artifact receipt digest');
      return { record: { ...result.record, digest: result.record.digest } };
    },
    retryRetiredPublication: async (input: Parameters<ArtifactService['put']>[0]) => {
      const result = await artifacts.retryRetiredPublication(input);
      if (!result.record.digest) throw new Error('No artifact receipt digest');
      return { record: { ...result.record, digest: result.record.digest } };
    }
  };
  return {
    root,
    putPort,
    db,
    owner,
    guard,
    validate,
    meta,
    blobs,
    artifacts,
    transfers,
    policy,
    advance: () => {
      now += 20 * 60_000;
    },
    revoke: () => db.query('UPDATE test_access SET allowed=0'),
    restore: () => db.query('UPDATE test_access SET allowed=1'),
    close: async () => {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it.each(['find', 'readChunk'] as const)(
  'holds document access through peer chunk %s await',
  async (point) => {
    const f = await fixture();
    try {
      const bytes = Buffer.from('owned document bytes'),
        resourceId = newEntityId();
      const grant = {
        id: newEntityId(),
        pairingId: newEntityId(),
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        sync: {
          resourceKind: 'document' as const,
          resourceIds: [resourceId],
          includeContent: true,
          allowImport: false,
          retentionSeconds: 600
        }
      };
      const peer = new LocalPeerSyncContent({
        documents: {
          readDocument: async () => ({
            id: resourceId,
            version: 1,
            digest: documentDigest(bytes),
            content: bytes
          })
        },
        documentAccess: f.guard,
        transfers: f.transfers,
        policy: f.policy
      } as unknown as ConstructorParameters<typeof LocalPeerSyncContent>[0]);
      const body = {
        version: 1,
        pairingId: grant.pairingId,
        grantId: grant.id,
        resourceId,
        resourceVersion: 1,
        digest: `sha256:${documentDigest(bytes)}`
      };
      const prepared = await peer.remote(
        f.owner,
        newEntityId(),
        'recipient',
        grant,
        '/v1/sync/content/prepare',
        body,
        async () => {}
      );
      const gate = pause();
      if (point === 'find') {
        const original = f.transfers.find.bind(f.transfers);
        f.transfers.find = async (...args) => {
          const result = await original(...args);
          await gate.wait();
          return result;
        };
      } else {
        const original = f.transfers.readChunk.bind(f.transfers);
        f.transfers.readChunk = async (...args) => {
          const result = await original(...args);
          await gate.wait();
          return result;
        };
      }
      const pending = peer.remote(
        f.owner,
        newEntityId(),
        'recipient',
        grant,
        '/v1/sync/content/chunk',
        { ...body, transferId: (prepared as { transferId: string }).transferId, index: 0 },
        async () => {}
      );
      const outcome = pending.then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      await gate.reached;
      await f.revoke();
      gate.resume();
      expect(await outcome).toHaveProperty('error');
    } finally {
      await f.close();
    }
  }
);

it('holds export authorization at original artifact available commit and interrupted recovery', async () => {
  const f = await fixture();
  try {
    const bytes = Buffer.from('owned export document'),
      digest = documentDigest(bytes);
    const authority = new SessionResourceAuthority(
      {
        documents: {
          describe: async () => ({ digest, contentLength: bytes.length, format: 'text' }),
          read: async () => bytes
        }
      },
      f.guard
    );
    const channel = createArtifactExportChannel({ authority, artifacts: f.putPort });
    const gate = pause(),
      commit = f.blobs.commit.bind(f.blobs);
    f.blobs.commit = async (...args) => {
      const result = await commit(...args);
      await gate.wait();
      return result;
    };
    const input: Parameters<typeof channel.deliver>[0] = {
      tenantId: f.owner.tenantId,
      actor: { type: 'human', id: f.owner.userId },
      idempotencyKey: 'export',
      target: { kind: 'export', targetId: 'owned', destination: 'owned' },
      items: [
        { resourceId: `document:${newEntityId()}`, versionRef: 'v1', digest: `sha256:${digest}` }
      ],
      validate: async () => {}
    };
    const pending = channel.deliver(input);
    await gate.reached;
    await f.revoke();
    gate.resume();
    const result = await pending;
    expect(result.outcome).not.toBe('succeeded');
    expect(await f.meta.list(f.owner.tenantId, { limit: 10, status: 'available' })).toHaveLength(0);
    await f.restore();
    f.advance();
    const reopened = new ArtifactService(
      new SqlArtifactMetaStore(sqliteEngine(f.db)),
      f.blobs,
      () => new Date(Date.now() + 30 * 60_000)
    );
    expect((await reopened.reconcile()).promoted).toBe(0);
    const retired = (await f.meta.list(f.owner.tenantId, { limit: 10 }))[0]!;
    expect(retired.status).toBe('failed');
    expect((await channel.deliver(input)).outcome).toBe('unknown');
    f.blobs.commit = commit;
    const retry = await channel.deliver({ ...input, retryRetired: true });
    expect(retry).toMatchObject({ outcome: 'succeeded', externalKey: retired.id });
    expect(await f.meta.list(f.owner.tenantId, { limit: 10, status: 'available' })).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it.each([
  'allowed',
  'stop-before-available',
  'member-before-available',
  'member-before-receipt'
] as const)(
  'holds original Session/member/source facts through export SQL and receipt (%s)',
  async (point) => {
    const f = await fixture();
    try {
      const sessions = await openSqliteSessionStore(f.db);
      const resources = await openSqliteSessionResourceStore(f.db);
      const documents = new SqliteDocumentStore(
        f.db,
        new DocumentContentStore(new FsObjectStore(join(f.root, 'document-objects')))
      );
      await documents.initialize();
      const actor = { type: 'human' as const, id: f.owner.userId },
        scope = { tenantId: f.owner.tenantId },
        sessionId = newEntityId();
      await sessions.createSession({
        ...scope,
        sessionId,
        workspaceId: 'personal',
        ownerType: 'human',
        ownerId: actor.id,
        title: 'export',
        now: new Date()
      });
      await sessions.addMembership({
        ...scope,
        sessionId,
        principalType: 'human',
        principalId: newEntityId(),
        role: 'owner',
        historyGrant: true,
        now: new Date()
      });
      const items = [];
      for (const text of ['first owned document', 'second owned document']) {
        const id = newEntityId(),
          content = Buffer.from(text),
          digest = documentDigest(content);
        await documents.commitBatch(f.owner, id, {
          expectedVersion: 0,
          revision: { id, version: 1, content, digest, format: 'text', sourceName: 'source.txt' },
          proposals: [],
          receipt: { key: 'create', digest, response: {} }
        });
        items.push({ resourceId: `document:${id}`, versionRef: 'v1', digest: `sha256:${digest}` });
      }
      const authority = new SessionResourceAuthority(
        { documents: new DocumentStoreRevisionSource(documents, true) },
        f.guard
      );
      const delivery = new SessionDelivery({
        store: sessions,
        deliveries: resources,
        authority,
        withAccess: localSessionDeliveryAccess(f.db),
        channels: new Map([
          ['export', createArtifactExportChannel({ authority, artifacts: f.putPort })]
        ])
      });
      const drafted = await delivery.draft(scope, actor, sessionId, {
        items,
        targets: [{ kind: 'export', targetId: 'documents', destination: 'owned' }]
      });
      if (drafted.outcome !== 'drafted') throw new Error(JSON.stringify(drafted));
      const manifestId = drafted.manifest.manifestId;
      expect((await delivery.approve(scope, actor, manifestId)).outcome).toBe('approved');
      const gate = pause();
      const query = f.db.query.bind(f.db);
      if (point === 'member-before-receipt') {
        const appendReceipt = resources.appendReceipt.bind(resources);
        resources.appendReceipt = async (input) => {
          await gate.wait();
          return appendReceipt(input);
        };
      } else if (point !== 'allowed') {
        let paused = false;
        f.db.query = async (sql, params) => {
          const atAvailable = sql.startsWith('UPDATE artifacts SET') && params?.[0] === 'available';
          if (!paused && atAvailable) {
            paused = true;
            await gate.wait();
          }
          return query(sql, params);
        };
      }
      const pending = delivery.execute(scope, manifestId, 'documents', actor);
      const outcome = pending.then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      if (point !== 'allowed') {
        await Promise.race([
          gate.reached,
          outcome.then((result) => {
            throw new Error('Export settled before the selected SQL: ' + JSON.stringify(result));
          })
        ]);
        if (point === 'stop-before-available')
          expect(
            (await sessions.bumpStopEpoch(scope, sessionId, 0, new Date(), true)).outcome
          ).toBe('bumped');
        else
          expect(
            (await sessions.removeMembership(scope, sessionId, 'human', actor.id, new Date()))
              .outcome
          ).toBe('removed');
        gate.resume();
      }
      const result = await outcome;
      const manifest = await resources.getManifest(scope, manifestId);
      const available = await f.meta.list(f.owner.tenantId, { limit: 10, status: 'available' });
      if (point === 'allowed') {
        expect(result).toHaveProperty('value.outcome', 'delivered');
        expect(manifest?.receipts).toMatchObject([{ outcome: 'succeeded' }]);
        expect(available).toHaveLength(1);
        expect(
          (await sessions.listEvents(scope, sessionId, {})).events.some(
            (event) => event.type === 'delivery.receipt'
          )
        ).toBe(true);
      } else {
        expect(result).toHaveProperty('error');
        expect(manifest?.receipts.some((receipt) => receipt.outcome === 'succeeded')).toBe(false);
        expect(available).toHaveLength(point === 'member-before-receipt' ? 1 : 0);
      }
    } finally {
      await f.close();
    }
  }
);

it.each(['source-read', 'verified-commit'] as const)(
  'does not publish a prepared document transfer after revocation at %s',
  async (point) => {
    const f = await fixture();
    try {
      const bytes = Buffer.from('owned transfer'),
        resourceId = newEntityId();
      const grant = {
        id: newEntityId(),
        pairingId: newEntityId(),
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        sync: {
          resourceKind: 'document' as const,
          resourceIds: [resourceId],
          includeContent: true,
          allowImport: false,
          retentionSeconds: 600
        }
      };
      const peer = new LocalPeerSyncContent({
        documents: {
          readDocument: async () => ({
            id: resourceId,
            version: 1,
            digest: documentDigest(bytes),
            content: bytes
          })
        },
        documentAccess: f.guard,
        transfers: f.transfers,
        policy: f.policy
      } as unknown as ConstructorParameters<typeof LocalPeerSyncContent>[0]);
      const gate = pause();
      if (point === 'source-read') {
        const find = f.transfers.find.bind(f.transfers);
        f.transfers.find = async (...args) => {
          const result = await find(...args);
          await gate.wait();
          return result;
        };
      } else {
        const query = f.db.query.bind(f.db);
        f.db.query = async (sql, params) => {
          if (sql.startsWith('UPDATE material_transfers SET state=') && params?.[0] === 'verified')
            await gate.wait();
          return query(sql, params);
        };
      }
      const pending = peer.remote(
        f.owner,
        newEntityId(),
        'recipient',
        grant,
        '/v1/sync/content/prepare',
        {
          version: 1,
          pairingId: grant.pairingId,
          grantId: grant.id,
          resourceId,
          resourceVersion: 1,
          digest: `sha256:${documentDigest(bytes)}`
        },
        async () => {}
      );
      const outcome = pending.then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      await Promise.race([
        gate.reached,
        outcome.then((value) => {
          throw new Error(JSON.stringify(value));
        })
      ]);
      await f.revoke();
      gate.resume();
      expect(await outcome).toHaveProperty('error');
      expect(
        (
          await f.db.query(
            "SELECT id FROM material_transfers WHERE state IN ('verified','committed')"
          )
        ).rows
      ).toHaveLength(0);
      if (point === 'source-read')
        expect((await f.db.query('SELECT id FROM material_transfers')).rows).toHaveLength(0);
    } finally {
      await f.close();
    }
  }
);

it('retries only proven retired artifact identity, reserves capacity and excludes concurrent writers', async () => {
  const f = await fixture();
  try {
    const bytes = Buffer.from('retired export');
    const input = () => ({
      tenantId: f.owner.tenantId,
      createdBy: f.owner.userId,
      name: 'export.zip',
      mediaType: 'application/zip',
      expectedDigest: `sha256:${documentDigest(bytes)}`,
      idempotencyKey: 'original-content-key',
      recoveryPolicy: 'retire-on-interruption' as const,
      content: (async function* () {
        yield bytes;
      })()
    });
    const original = await f.artifacts.put(input());
    await f.meta.updateStatus(
      f.owner.tenantId,
      original.record.id,
      { status: 'failed', failureReason: 'publication_failed' },
      new Date()
    );
    for (const change of [
      { createdBy: newEntityId() },
      { name: 'other.zip' },
      { mediaType: 'text/plain' },
      { expectedDigest: `sha256:${'f'.repeat(64)}` }
    ])
      await expect(f.artifacts.retryRetiredPublication({ ...input(), ...change })).rejects.toThrow(
        'identity conflict'
      );
    const constrained = new ArtifactService(f.meta, f.blobs, () => new Date(), {
      maxObjectBytes: 100,
      maxStoredBytes: 1000,
      maxOwnerStoredBytes: 1000,
      maxUploads: 0,
      maxOwnerUploads: 0
    });
    await expect(constrained.retryRetiredPublication(input())).rejects.toThrow('capacity');
    expect((await f.meta.get(f.owner.tenantId, original.record.id))?.status).toBe('failed');
    const gate = pause(),
      put = f.blobs.putStaging.bind(f.blobs);
    f.blobs.putStaging = async (...args) => {
      await gate.wait();
      return put(...args);
    };
    const pending = f.artifacts.retryRetiredPublication(input());
    await gate.reached;
    await expect(f.artifacts.retryRetiredPublication(input())).rejects.toThrow(
      'not proven retired'
    );
    gate.resume();
    expect((await pending).record).toMatchObject({
      id: original.record.id,
      status: 'available',
      recoveryPolicy: 'retire-on-interruption'
    });
    expect((await f.artifacts.retryRetiredPublication(input())).replayed).toBe(true);
    for (const status of ['verifying', 'uploading', 'deleted'] as const) {
      await f.meta.updateStatus(f.owner.tenantId, original.record.id, { status }, new Date());
      await expect(f.artifacts.retryRetiredPublication(input())).rejects.toThrow(
        'not proven retired'
      );
    }
  } finally {
    await f.close();
  }
});
