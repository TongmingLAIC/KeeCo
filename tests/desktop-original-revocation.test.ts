import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  ArtifactService,
  InMemoryBlobStore,
  openSqliteArtifactMetaStore,
  openSqliteArtifactReferenceIndex
} from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { openSqliteSessionResourceStore, openSqliteSessionStore } from '@keeco/session';
import { sqliteCommitFence, SqliteDatabase } from '@keeco/storage';
import { localFileArtifacts } from '../apps/api/src/local-file-artifacts.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it('fences sent and queued inputs at the same write that revokes an unused local draft', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-revoke-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  try {
    const { tenantId, userId, ownerId, deviceId } = await ensureTestLocalOwner(db);
    const meta = await openSqliteArtifactMetaStore(db);
    const references = await openSqliteArtifactReferenceIndex(db);
    await openSqliteSessionResourceStore(db);
    await openSqliteSessionStore(db);
    const originals = { read: vi.fn() };
    const service = new ArtifactService(
      meta,
      new InMemoryBlobStore(),
      undefined,
      undefined,
      references,
      originals
    );
    const add = () =>
      service.referenceOriginal({
        tenantId,
        createdBy: userId,
        name: 'note.txt',
        mediaType: 'text/plain',
        content: Buffer.from('original'),
        seal: async (record) => record.id
      });
    const draft = await add(),
      sent = await add();
    const scoped = localFileArtifacts(
      service,
      meta,
      async (_invocation, _actor, permission, _args, action) => {
        expect(permission).toBe('files.manage');
        return action();
      },
      {
        kind: 'human',
        principal: {
          kind: 'local-owner',
          ownerId,
          deviceId,
          scope: { tenantId, userId },
          proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
        }
      },
      { tenantId, userId },
      sqliteCommitFence(db)
    );
    const commit = vi.fn(async () => true);
    await expect(
      service.removeUnreferencedOriginal({ tenantId, userId: newEntityId() }, draft.id, commit)
    ).rejects.toMatchObject({ code: 'artifact_not_found' });
    expect(commit).not.toHaveBeenCalled();
    await expect(scoped.revokeOriginal!(draft.id)).resolves.toBe(true);
    expect(await meta.get(tenantId, draft.id)).toMatchObject({ status: 'deleted', blobKey: null });
    vi.spyOn(references, 'retained').mockImplementationOnce(async () => {
      await db.query(
        `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,kind,content,attachment_version_ids,status,created_at,updated_at)
         VALUES(?,?,?,1,'human',?,'advance','{}',?,'queued',1,1)`,
        [newEntityId(), newEntityId(), tenantId, userId, JSON.stringify([sent.id])]
      );
      return false;
    });
    await expect(scoped.revokeOriginal!(sent.id)).rejects.toMatchObject({
      code: 'sqlite_compare_and_swap_failed'
    });
    expect(await meta.get(tenantId, sent.id)).toMatchObject({
      status: 'available',
      blobKey: sent.blobKey
    });
    expect(originals.read).not.toHaveBeenCalled();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
