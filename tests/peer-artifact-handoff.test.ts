import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { openSqliteHandoffStore } from '@keeco/session';
import { LocalArtifactHandoff } from '../apps/api/src/local-artifact-handoff.js';

it('hands the original artifact identity to an independent account with atomic activation and source fencing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-artifact-handoff-'));
  const databases: SqliteDatabase[] = [];
  try {
    const boot = async (name: string) => {
      const db = await SqliteDatabase.open(join(root, `${name}.sqlite`));
      databases.push(db);
      const meta = await openSqliteArtifactMetaStore(db);
      const artifacts = new ArtifactService(meta, new FsBlobStore(join(root, name)));
      const store = await openSqliteHandoffStore(db);
      const nodeId = newEntityId();
      const owner = {
        ...(await ensureTestLocalOwner(db)),
        pairingId: newEntityId(),
        grantId: newEntityId()
      };
      const governance = { verify: async () => ({ allowed: true, policyRevision: 1 }) };
      const handoff = new LocalArtifactHandoff({
        store,
        artifacts,
        nodeId: () => nodeId,
        governance
      });
      return { db, meta, artifacts, store, nodeId, owner, handoff };
    };
    const a = await boot('a'),
      b = await boot('b');
    const bytes = Buffer.from('original artifact bytes');
    const content = async function* () {
      yield bytes;
    };
    const original = (
      await a.artifacts.put({
        tenantId: a.owner.tenantId,
        createdBy: a.owner.userId,
        name: 'file.txt',
        mediaType: 'text/plain',
        content: content()
      })
    ).record;
    const prepared = await a.handoff.prepare(a.owner, original.id, b.nodeId);
    await expect(a.artifacts.remove(a.owner.tenantId, original.id)).rejects.toThrow(
      'frozen or sealed'
    );
    await b.handoff.stage(b.owner, prepared.record, prepared.snapshot);
    await expect(b.artifacts.get(b.owner.tenantId, original.id)).rejects.toThrow('not found');
    await b.handoff.stage(b.owner, prepared.record, prepared.snapshot);
    const sealed = await a.handoff.seal(prepared.record.transferId);
    await expect(
      b.handoff.activate(b.owner, sealed.record, { ...sealed.proof, epoch: sealed.proof.epoch + 1 })
    ).rejects.toThrow();
    await expect(b.artifacts.get(b.owner.tenantId, original.id)).rejects.toThrow('not found');
    await b.handoff.activate(b.owner, sealed.record, sealed.proof);
    await a.handoff.complete(sealed.record.transferId, sealed.proof);
    await b.handoff.complete(sealed.record.transferId, sealed.proof);
    const moved = await b.artifacts.open(b.owner.tenantId, original.id);
    expect(moved.record.id).toBe(original.id);
    expect(moved.record.createdBy).toBe(b.owner.userId);
    expect(moved.record.tenantId).toBe(b.owner.tenantId);
    const chunks = [];
    for await (const part of moved.stream) chunks.push(Buffer.from(part));
    expect(Buffer.concat(chunks)).toEqual(bytes);
    expect(
      (await b.meta.storageUsage({ tenantId: b.owner.tenantId, createdBy: b.owner.userId })).bytes
    ).toBe(bytes.length);
    await expect(a.artifacts.remove(a.owner.tenantId, original.id)).rejects.toThrow(
      'frozen or sealed'
    );
    await expect(a.handoff.abort(sealed.record.transferId)).rejects.toThrow('cannot be aborted');
    await expect(
      b.handoff.prepare({ ...b.owner, userId: newEntityId() }, original.id, a.nodeId)
    ).rejects.toThrow();
    const c = await boot('c');
    const onward = await b.handoff.prepare(b.owner, original.id, c.nodeId);
    expect(onward.record.epoch).toBe(2);
    await c.handoff.stage(c.owner, onward.record, onward.snapshot);
    const onwardSeal = await b.handoff.seal(onward.record.transferId);
    await c.handoff.activate(c.owner, onwardSeal.record, onwardSeal.proof);
    await b.handoff.complete(onward.record.transferId, onwardSeal.proof);
    await c.handoff.complete(onward.record.transferId, onwardSeal.proof);
    await expect(b.handoff.activate(b.owner, sealed.record, sealed.proof)).rejects.toThrow(
      'superseded'
    );
    await expect(b.artifacts.remove(b.owner.tenantId, original.id)).rejects.toThrow();
    await c.artifacts.remove(c.owner.tenantId, original.id);
    await expect(c.artifacts.open(c.owner.tenantId, original.id)).rejects.toThrow('deleted');
  } finally {
    for (const db of databases.reverse()) await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
