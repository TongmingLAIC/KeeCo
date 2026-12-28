import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteDocumentStore, documentDigest, documentHandoffState } from '@keeco/document';
import { openSqliteHandoffStore } from '@keeco/session';
import { LocalDocumentHandoff } from '../apps/api/src/local-document-handoff.js';

it('moves full document authority atomically between independent owners and permanently fences the old writer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-document-handoff-'));
  const databases: SqliteDatabase[] = [];
  try {
    const pairingId = newEntityId(),
      grantId = newEntityId(),
      id = newEntityId();
    const boot = async (name: string) => {
      const db = await SqliteDatabase.open(join(root, `${name}.sqlite`));
      databases.push(db);
      const documents = new SqliteDocumentStore(db);
      await documents.initialize();
      const handoffs = await openSqliteHandoffStore(db);
      const nodeId = newEntityId();
      const owner = {
        ...(await ensureTestLocalOwner(db)),
        pairingId,
        grantId
      };
      const governance = {
        verify: async ({ tenantId }: { tenantId: string }) => ({
          allowed: tenantId === owner.tenantId,
          policyRevision: 1
        })
      };
      const service = new LocalDocumentHandoff({
        store: handoffs,
        documents,
        nodeId: () => nodeId,
        governance
      });
      return { db, documents, handoffs, service, owner, nodeId, governance };
    };
    const a = await boot('source'),
      b = await boot('target');
    const content = Buffer.from('original\n');
    const revision = (version: number, bytes: Buffer) => ({
      id,
      version,
      content: bytes,
      digest: documentDigest(bytes),
      format: 'text' as const,
      sourceName: 'history.txt'
    });
    await a.documents.commitBatch(a.owner, id, {
      expectedVersion: 0,
      revision: revision(1, content),
      proposals: [],
      receipt: { key: 'original-create', digest: documentDigest(content), response: { version: 1 } }
    });
    const second = Buffer.from('amended\n');
    const proposalId = newEntityId();
    await a.documents.commitBatch(a.owner, id, {
      expectedVersion: 1,
      revision: revision(2, second),
      proposals: [
        {
          id: proposalId,
          baseVersion: 1,
          digest: documentDigest(content),
          content,
          metadata: { source: 'review' },
          status: 'pending'
        }
      ],
      receipt: { key: 'original-edit', digest: documentDigest(second), response: { version: 2 } }
    });
    const prepared = await a.service.prepare(a.owner, id, b.nodeId);
    expect(prepared.record.finalRevision).toBe(2);
    const forbidden = () =>
      a.documents.commitBatch(a.owner, id, {
        expectedVersion: 2,
        revision: revision(3, content),
        proposals: [],
        receipt: { key: 'late-write', digest: documentDigest(content), response: {} }
      });
    await expect(forbidden()).rejects.toThrow('资源授权已冻结或封存。');
    expect(await a.service.prepare(a.owner, id, b.nodeId)).toEqual(prepared);
    await b.service.stage(b.owner, prepared.record, prepared.snapshot);
    await expect(b.documents.readDocument(b.owner, id, 0)).rejects.toThrow(
      '此处的资源授权未生效。'
    );
    const sealed = await a.service.seal(prepared.record.transferId);
    await expect(a.service.abort(sealed.record.transferId)).rejects.toThrow('无法中止');
    await expect(
      b.service.activate(b.owner, sealed.record, { ...sealed.proof, epoch: sealed.proof.epoch + 1 })
    ).rejects.toThrow('证明与此移交不匹配。');
    expect(
      (await b.db.query('SELECT DISTINCT document_id FROM document_revisions')).rows
    ).toHaveLength(0);
    await b.db.query(
      "CREATE TEMP TRIGGER isolated_activation_failure BEFORE INSERT ON document_revisions BEGIN SELECT RAISE(ABORT,'isolated activation failure'); END"
    );
    await expect(b.service.activate(b.owner, sealed.record, sealed.proof)).rejects.toThrow(
      'isolated activation failure'
    );
    expect((await b.handoffs.read(sealed.record.transferId))?.phase).toBe('source-sealed');
    expect(
      (await b.db.query('SELECT DISTINCT document_id FROM document_revisions')).rows
    ).toHaveLength(0);
    await b.db.query('DROP TRIGGER isolated_activation_failure');
    await b.service.activate(b.owner, sealed.record, sealed.proof);
    await a.service.complete(sealed.record.transferId, sealed.proof);
    await b.service.complete(sealed.record.transferId, sealed.proof);
    expect(Buffer.from((await b.documents.readDocument(b.owner, id, 0)).content)).toEqual(second);
    expect(Buffer.from((await b.documents.readDocument(b.owner, id, 1)).content)).toEqual(content);
    expect((await b.documents.readProposal(b.owner, id, proposalId)).status).toBe('pending');
    expect(await b.documents.readReceipt(b.owner, id, 'original-edit')).toMatchObject({
      response: { version: 2 }
    });
    const result = await b.documents.commitBatch(b.owner, id, {
      expectedVersion: 2,
      revision: revision(3, content),
      proposals: [],
      receipt: { key: 'target-edit', digest: documentDigest(content), response: { version: 3 } }
    });
    expect(result.replayed).toBe(false);
    expect((await b.documents.readDocument(b.owner, id, 0)).version).toBe(3);
    const replay = await b.documents.commitBatch(b.owner, id, {
      expectedVersion: 0,
      revision: null,
      proposals: [],
      receipt: { key: 'original-edit', digest: documentDigest(second), response: {} }
    });
    expect(replay.replayed).toBe(true);
    expect(replay.receipt.response).toEqual({ version: 2 });
    await expect(forbidden()).rejects.toThrow('资源授权已冻结或封存。');
    expect(a.owner.ownerId).not.toBe(b.owner.ownerId);
    await expect(b.documents.readDocument(a.owner, id, 0)).rejects.toThrow('document: not found');
    const restoredDocuments = new SqliteDocumentStore(a.db);
    await restoredDocuments.initialize();
    const restoredHandoffs = await openSqliteHandoffStore(a.db);
    new LocalDocumentHandoff({
      store: restoredHandoffs,
      documents: restoredDocuments,
      nodeId: () => a.nodeId,
      governance: a.governance
    });
    await expect(
      restoredDocuments.commitBatch(a.owner, id, {
        expectedVersion: 2,
        revision: revision(3, content),
        proposals: [],
        receipt: { key: 'restart-write', digest: documentDigest(content), response: {} }
      })
    ).rejects.toThrow('资源授权已冻结或封存。');
    expect(
      (await b.db.query('SELECT transfer_id FROM document_handoff_staging')).rows
    ).toHaveLength(0);
    await expect(
      a.service.prepare(
        { ...a.owner, grantId: newEntityId(), pairingId: newEntityId() },
        id,
        newEntityId()
      )
    ).rejects.toThrow('资源授权已被封存移出。');
    const invalid = JSON.parse(prepared.snapshot);
    invalid.revisions[0].content = Buffer.from('tampered history').toString('base64');
    expect(() => documentHandoffState(b.owner, id, JSON.stringify(invalid))).toThrow(
      'invalid handoff'
    );
    const collisionId = newEntityId();
    for (const host of [a, b])
      await host.documents.commitBatch(host.owner, collisionId, {
        expectedVersion: 0,
        revision: { ...revision(1, content), id: collisionId },
        proposals: [],
        receipt: { key: 'collision-create', digest: documentDigest(content), response: {} }
      });
    const collision = await a.service.prepare(a.owner, collisionId, b.nodeId);
    await expect(b.service.stage(b.owner, collision.record, collision.snapshot)).rejects.toThrow(
      'document: target already owns this identity'
    );
    expect(Buffer.from((await b.documents.readDocument(b.owner, collisionId, 0)).content)).toEqual(
      content
    );
    await a.service.abort(collision.record.transferId);
    await a.documents.commitBatch(a.owner, collisionId, {
      expectedVersion: 1,
      revision: { ...revision(2, second), id: collisionId },
      proposals: [],
      receipt: { key: 'after-abort', digest: documentDigest(second), response: {} }
    });
  } finally {
    for (const db of databases) await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
