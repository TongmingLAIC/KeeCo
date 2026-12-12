import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  ArtifactService,
  FsBlobStore,
  MaterialTransfer,
  ResumableMaterialTransfer,
  openSqliteArtifactReferenceIndex,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { openSqliteHandoffStore } from '@keeco/session';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { LocalArtifactHandoff } from '../apps/api/src/local-artifact-handoff.js';
import { LocalPeerHandoff } from '../apps/api/src/local-peer-handoff.js';
import {
  createPersonalFileReadBoundary,
  isPersonalFileArtifact
} from '../apps/api/src/local-file-ownership.js';

it('rechecks personal owner/source and read/peer policy for persisted handoff chunks; denial does not block abort', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-files-peer-read-')),
    db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const owner = {
        ...(await ensureTestLocalOwner(db)),
        pairingId: newEntityId(),
        grantId: newEntityId()
      },
      nodeId = newEntityId(),
      targetId = newEntityId();
    const meta = await openSqliteArtifactMetaStore(db);
    const artifacts = new ArtifactService(meta, new FsBlobStore(join(root, 'objects')));
    const refs = await openSqliteArtifactReferenceIndex(db);
    const policy = { review: async () => ({ allowed: true, disposition: 'fixed-copy' as const }) };
    const materials = new MaterialTransfer(artifacts, refs, policy);
    const transfers = new ResumableMaterialTransfer(db, join(root, 'staging'), materials);
    await transfers.initialize();
    const handoffs = await openSqliteHandoffStore(db);
    let allowed = true,
      peerAllowed = true;
    // Deterministic policy port, real SQLite original owners, handoff and cached transfer bytes. No model or network claim.
    const read = createPersonalFileReadBoundary(
      artifacts,
      meta,
      async (_actor, validate, action) => {
        await validate();
        if (!allowed) throw new Error('files_read_denied');
        const result = await action();
        await validate();
        if (!allowed) throw new Error('files_read_denied');
        return result;
      }
    );
    const handoff = new LocalArtifactHandoff({
      store: handoffs,
      artifacts,
      nodeId: () => nodeId,
      governance: { verify: async () => ({ allowed: true, policyRevision: 1 }) },
      authorizeSource: read
    });
    const put = (createdBy: string, managed: boolean) =>
      artifacts.put({
        tenantId: owner.tenantId,
        createdBy,
        name: 'original.txt',
        mediaType: 'text/plain',
        ...(managed
          ? {
              recoveryPolicy: 'retire-on-interruption' as const,
              personalSource: 'personal-file-v1' as const
            }
          : {}),
        content: (async function* () {
          yield Buffer.from('original private bytes');
        })()
      });
    const original = (await put(owner.userId, true)).record,
      internal = (await put(owner.userId, false)).record,
      foreign = (await put(newEntityId(), true)).record;
    expect(await isPersonalFileArtifact(meta, owner, internal)).toBe(false);
    await expect(read(owner, internal.id, async () => true)).rejects.toThrow('not found');
    await expect(read(owner, foreign.id, async () => true)).rejects.toThrow('not found');
    expect((await artifacts.get(owner.tenantId, internal.id)).id).toBe(internal.id);
    const grant = {
      id: owner.grantId,
      pairingId: owner.pairingId,
      revision: 1,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      handoff: { resourceKind: 'artifact', resourceIds: [original.id] }
    };
    const peer = { deviceId: targetId } as never;
    const make = (transfers: ResumableMaterialTransfer) =>
      new LocalPeerHandoff({
        peer: {
          authorization: {
            authorize: async () => {
              if (!peerAllowed) throw new Error('peer_denied');
              return grant;
            }
          }
        } as never,
        store: handoffs,
        handoff,
        resourceHandoffs: {
          artifact: {
            handoff,
            read: (actor, id) => read(actor, id, () => artifacts.get(actor.tenantId, id))
          }
        },
        documents: {} as never,
        documentAccess: async () => {
          throw new Error('artifact transfer must not consume documents');
        },
        transfers,
        artifacts,
        policy,
        actor: async () => owner,
        artifactRead: read
      });
    const transport = make(transfers),
      base = {
        version: 1,
        pairingId: owner.pairingId,
        grantId: owner.grantId,
        resourceId: original.id
      };
    const prepared = (await transport.remote(
      nodeId,
      peer,
      '/v1/handoff/prepare',
      base,
      'verified-peer-token'
    )) as { record: { transferId: string }; material: { transferId: string } };
    const chunk = {
      ...base,
      transferId: prepared.record.transferId,
      materialId: prepared.material.transferId,
      index: 0
    };
    expect(
      await transport.remote(nodeId, peer, '/v1/handoff/chunk', chunk, 'verified-peer-token')
    ).toBeTruthy();
    allowed = false;
    await expect(
      transport.remote(nodeId, peer, '/v1/handoff/chunk', chunk, 'verified-peer-token')
    ).rejects.toThrow('files_read_denied');
    const reopened = new ResumableMaterialTransfer(db, join(root, 'staging'), materials);
    await reopened.initialize();
    await expect(
      make(reopened).remote(nodeId, peer, '/v1/handoff/chunk', chunk, 'verified-peer-token')
    ).rejects.toThrow('files_read_denied');
    allowed = true;
    const actual = transfers.readChunk.bind(transfers);
    const intercepted = vi.spyOn(transfers, 'readChunk').mockImplementation(async (...args) => {
      const bytes = await actual(...args);
      allowed = false;
      return bytes;
    });
    await expect(
      transport.remote(nodeId, peer, '/v1/handoff/chunk', chunk, 'verified-peer-token')
    ).rejects.toThrow('files_read_denied');
    intercepted.mockRestore();
    allowed = true;
    const revokedPeer = vi.spyOn(transfers, 'readChunk').mockImplementation(async (...args) => {
      const bytes = await actual(...args);
      peerAllowed = false;
      return bytes;
    });
    await expect(
      transport.remote(nodeId, peer, '/v1/handoff/chunk', chunk, 'verified-peer-token')
    ).rejects.toThrow('peer_denied');
    revokedPeer.mockRestore();
    peerAllowed = true;
    allowed = false;
    await expect(
      transport.remote(
        nodeId,
        peer,
        '/v1/handoff/abort',
        { ...base, transferId: prepared.record.transferId },
        'verified-peer-token'
      )
    ).resolves.toMatchObject({ record: { phase: 'aborted' } });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
