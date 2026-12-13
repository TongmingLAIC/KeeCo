import { readingPositionOf } from '@keeco/session';
import {
  readRemoteRunContinuation,
  remoteRunContinuationReference,
  type RunStore,
  type RemoteRunContinuationRef
} from '@keeco/agent-runtime';
import type { CoreMemoryPort } from '@keeco/plugins/memory';
import type { ScopedMemoryActor } from '@keeco/execution-plane';
import {
  sessionContentSnapshotSchema,
  type SessionContentReference,
  memoryScopeRefSchema,
  type MemoryScopeRef
} from '@keeco/contracts';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { PeerTrustError, type PeerGrant, type PeerPair } from '@keeco/identity';
import { PeerFileSnapshotViewSchema } from '@keeco/contracts';
import type { PeerConnectionsService } from '@keeco/connections';
import {
  ResumableMaterialTransfer,
  type MaterialPolicyPort,
  type MaterialDescriptor,
  type ArtifactService
} from '@keeco/artifacts';
import { documentDigest, type DocumentStore } from '@keeco/document';
import type { SqlSyncReplicas, SessionStore, SessionContextService } from '@keeco/session';

const id = z.uuidv7();
const request = z
  .object({
    version: z.literal(1),
    pairingId: id,
    grantId: id,
    resourceId: id,
    resourceVersion: z.number().int().positive(),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    checkpointId: id.optional(),
    transferId: id.optional(),
    index: z.number().int().nonnegative().optional()
  })
  .strict();
export type PeerSyncContentRef = Pick<
  z.infer<typeof request>,
  'resourceId' | 'resourceVersion' | 'digest' | 'checkpointId'
>;
type ContentGrant = Pick<PeerGrant, 'id' | 'pairingId' | 'expiresAt'> & {
  sync?: PeerGrant['sync'] | undefined;
};
type Actor = { ownerId: string; tenantId: string; userId: string };

export async function sessionContentReferences<
  T extends { attachmentVersionIds?: readonly string[] }
>(
  sections: readonly T[],
  metadata: (
    id: string
  ) => Promise<{ artifactId: string; digest: string; name: string; mediaType: string }>
) {
  const attachmentIds = [
    ...new Set(sections.flatMap((section) => [...(section.attachmentVersionIds ?? [])]))
  ];
  if (attachmentIds.length > 64) throw new PeerTrustError('peer_material_too_large', 413);
  const aliases = new Map<string, string>();
  const references = new Map<string, SessionContentReference>();
  for (const id of attachmentIds) {
    const value = await metadata(id);
    aliases.set(id, value.artifactId);
    references.set(value.artifactId, {
      resourceId: value.artifactId,
      resourceVersion: 1,
      digest: value.digest,
      name: value.name,
      mediaType: value.mediaType
    });
  }
  return {
    contentRefs: [...references.values()],
    sections: sections.map((section) => ({
      ...section,
      ...(section.attachmentVersionIds?.length
        ? { attachmentVersionIds: section.attachmentVersionIds.map((id) => aliases.get(id)!) }
        : {})
    }))
  };
}

/** Original document/artifact owners and the same resumable material ledger used by peer files. */
export class LocalPeerSyncContent {
  constructor(
    private readonly deps: {
      peer: PeerConnectionsService;
      transfers: ResumableMaterialTransfer;
      policy: MaterialPolicyPort;
      artifacts: ArtifactService;
      assertArtifactTransferable?(
        actor: { tenantId: string; userId: string },
        id: string
      ): Promise<void>;
      documents: DocumentStore;
      documentAccess: import('@keeco/document').DocumentConsumerGuard;
      runs?: RunStore;
      memory?: () => CoreMemoryPort<ScopedMemoryActor> | undefined;
      sessions?: {
        store: SessionStore;
        context(): SessionContextService;
        workspaceId: string;
        attachmentMetadata(
          actor: Actor,
          id: string
        ): Promise<{ artifactId: string; digest: string; name: string; mediaType: string }>;
      };
      replicas: SqlSyncReplicas;
    }
  ) {}
  private key(grant: ContentGrant, ref: PeerSyncContentRef) {
    return `sync:${grant.id}:${ref.resourceId}:${ref.resourceVersion}:${ref.digest}`;
  }
  private descriptor(
    actor: Actor,
    grant: ContentGrant,
    manifest: { name: string; mediaType: string; digest: string },
    recipient: string
  ): MaterialDescriptor {
    return {
      tenantId: actor.tenantId,
      createdBy: actor.userId,
      ...manifest,
      purpose: 'reference',
      recipients: [recipient],
      retentionUntil: grant.expiresAt
    };
  }
  private async memorySource(
    actor: Actor,
    grant: ContentGrant,
    ref: Pick<PeerSyncContentRef, 'resourceId' | 'resourceVersion'>
  ) {
    if (
      !grant.sync?.includeContent ||
      grant.sync.resourceKind !== 'memory' ||
      !grant.sync.resourceIds.includes(ref.resourceId)
    )
      throw new PeerTrustError('peer_resource_denied');
    const core = this.deps.memory?.();
    if (!core) throw new PeerTrustError('peer_sync_memory_unavailable', 503);
    const principal = { user: { id: actor.userId, tenantId: actor.tenantId } };
    const scopes = await core.scopes(principal);
    const current = (await core.currentMany(principal, scopes)).find(
      (record) => record?.id === ref.resourceId
    );
    if (
      !current ||
      current.deleted ||
      current.body === null ||
      current.revision !== ref.resourceVersion
    )
      throw new PeerTrustError('peer_sync_content_conflict', 409);
    const bytes = Buffer.from(
      JSON.stringify({
        version: 1,
        resourceKind: 'memory',
        resourceId: current.id,
        revision: current.revision,
        body: current.body,
        private: current.private,
        enabled: current.enabled,
        scope: current.scope
      })
    );
    return { bytes, name: 'memory.json', mediaType: 'application/json' };
  }
  private async sessionSource(
    actor: Actor,
    grant: ContentGrant,
    ref: Pick<PeerSyncContentRef, 'resourceId' | 'resourceVersion'>
  ) {
    const owner = this.deps.sessions;
    if (
      !owner ||
      !grant.sync?.includeContent ||
      grant.sync.resourceKind !== 'session' ||
      !grant.sync.resourceIds.includes(ref.resourceId)
    )
      throw new PeerTrustError('peer_resource_denied');
    const scope = { tenantId: actor.tenantId };
    const session = await owner.store.getSession(scope, ref.resourceId);
    if (
      !session ||
      session.ownerType !== 'human' ||
      session.ownerId !== actor.userId ||
      session.lifecycle === 'tombstoned' ||
      Math.max(1, session.nextEventSeq) !== ref.resourceVersion
    )
      throw new PeerTrustError('peer_sync_content_conflict', 409);
    const members = await owner.store.listMemberships(scope, session.id);
    if (
      members.some(
        (member) =>
          member.status === 'active' &&
          member.principalType === 'human' &&
          member.principalId !== actor.userId
      )
    )
      throw new PeerTrustError('peer_material_audience_denied');
    const snapshot = await owner.context().buildSnapshot(scope, session.id, {
      position: readingPositionOf(session, members, 'human', actor.userId)!
    });
    const prepared = await sessionContentReferences(snapshot.sections, (id) =>
      owner.attachmentMetadata(actor, id)
    );
    const after = await owner.store.getSession(scope, session.id);
    if (
      !after ||
      after.nextEventSeq !== session.nextEventSeq ||
      after.policyRevision !== session.policyRevision ||
      after.lifecycle === 'tombstoned'
    )
      throw new PeerTrustError('peer_sync_content_conflict', 409);
    const bytes = Buffer.from(
      JSON.stringify({
        version: 1,
        resourceKind: 'session',
        resourceId: session.id,
        revision: ref.resourceVersion,
        title: session.title,
        contentRefs: prepared.contentRefs,
        context: prepared.sections.map((section) => ({
          role: section.role,
          text: section.text,
          inputId: null,
          ...(section.attachmentVersionIds?.length
            ? { attachmentVersionIds: [...section.attachmentVersionIds] }
            : {})
        }))
      })
    );
    if (bytes.length > 32 * 1024 * 1024) throw new PeerTrustError('peer_material_too_large', 413);
    return { bytes, name: 'session.json', mediaType: 'application/json' };
  }
  private async source(
    actor: Actor,
    grant: ContentGrant,
    ref: PeerSyncContentRef,
    assert: () => Promise<void>
  ) {
    if (!grant.sync?.includeContent || !grant.sync.resourceIds.includes(ref.resourceId))
      throw new PeerTrustError('peer_resource_denied');
    if (ref.checkpointId) {
      const checkpoint = await this.deps.runs?.getCheckpoint(ref.checkpointId);
      const run = checkpoint ? await this.deps.runs?.getRun(checkpoint.runId) : null;
      if (
        !checkpoint ||
        !run ||
        checkpoint.reason !== 'sealed-remote-continuation-v1' ||
        run.tenantId !== actor.tenantId ||
        run.input.principal?.subject.id !== actor.userId ||
        !['canceled', 'failed', 'succeeded'].includes(run.status) ||
        grant.sync.resourceKind !== 'session'
      )
        throw new PeerTrustError('peer_resource_denied');
      const value = readRemoteRunContinuation(checkpoint.state);
      const reference = remoteRunContinuationReference(value);
      if (
        value.sourceGrantId !== grant.id ||
        value.sourceSessionId !== ref.resourceId ||
        reference.snapshotDigest !== ref.digest ||
        Date.parse(value.sealedAt) !== ref.resourceVersion
      )
        throw new PeerTrustError('peer_sync_content_conflict', 409);
      return {
        bytes: Buffer.from(JSON.stringify(value)),
        name: 'run-continuation.json',
        mediaType: 'application/json'
      };
    }
    if (grant.sync.resourceKind === 'session') {
      const source = await this.sessionSource(actor, grant, ref);
      if (`sha256:${documentDigest(source.bytes)}` !== ref.digest)
        throw new PeerTrustError('peer_sync_content_conflict', 409);
      return source;
    }
    if (grant.sync.resourceKind === 'memory') {
      const source = await this.memorySource(actor, grant, ref);
      if (`sha256:${documentDigest(source.bytes)}` !== ref.digest)
        throw new PeerTrustError('peer_sync_content_conflict', 409);
      return source;
    }
    if (grant.sync.resourceKind === 'document') {
      const d = await this.deps.documentAccess(actor, 'export', assert, () =>
        this.deps.documents.readDocument(actor, ref.resourceId, ref.resourceVersion)
      );
      if (`sha256:${d.digest}` !== ref.digest || d.version !== ref.resourceVersion)
        throw new PeerTrustError('peer_sync_content_conflict', 409);
      return {
        bytes: d.content,
        name: d.sourceName || `${d.id}.bin`,
        mediaType: 'application/octet-stream'
      };
    }
    if (grant.sync.resourceKind === 'artifact') {
      await this.deps.assertArtifactTransferable?.(actor, ref.resourceId);
      const opened = await this.deps.artifacts.open(actor.tenantId, ref.resourceId);
      if (
        opened.record.createdBy !== actor.userId ||
        opened.record.digest !== ref.digest ||
        ref.resourceVersion !== 1
      )
        throw new PeerTrustError('peer_resource_denied');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const bytes of opened.stream) {
        size += bytes.length;
        if (size > 32 * 1024 * 1024) throw new PeerTrustError('peer_material_too_large', 413);
        chunks.push(Buffer.from(bytes));
      }
      return {
        bytes: Buffer.concat(chunks),
        name: opened.record.name,
        mediaType: opened.record.mediaType
      };
    }
    throw new PeerTrustError('peer_sync_content_unavailable', 409);
  }
  async remote(
    actor: Actor,
    deviceId: string,
    recipient: string,
    grant: ContentGrant,
    path: string,
    body: unknown,
    assert: () => Promise<void>
  ) {
    if (path === '/v1/sync/content/describe') {
      const ref = request.omit({ digest: true, transferId: true, index: true }).parse(body);
      await assert();
      const source =
        grant.sync?.resourceKind === 'session'
          ? await this.sessionSource(actor, grant, ref)
          : await this.memorySource(actor, grant, ref);
      await assert();
      return {
        resourceId: ref.resourceId,
        resourceVersion: ref.resourceVersion,
        digest: `sha256:${documentDigest(source.bytes)}`
      };
    }
    const ref = request.parse(body);
    if (!grant.sync?.includeContent || !grant.sync.resourceIds.includes(ref.resourceId))
      throw new PeerTrustError('peer_resource_denied');
    const key = this.key(grant, ref);
    const transfer = () =>
      this.deps.transfers.db.coordinate(`peer-sync-content:${actor.ownerId}:${key}`, async () => {
        await assert();
        // Original owner is consulted even on replay, so deletion cannot resurrect an old snapshot.
        const source = await this.source(actor, grant, ref, assert);
        let record = await this.deps.transfers.find(
          actor.ownerId,
          grant.pairingId,
          'outgoing',
          key
        );
        if (path === '/v1/sync/content/prepare') {
          if (!record || !['verified', 'committed'].includes(record.state)) {
            const manifest = ResumableMaterialTransfer.manifest(
              {
                sourceDeviceId: deviceId,
                resourceId: ref.resourceId,
                path: `${grant.sync!.resourceKind}/${ref.resourceId}`,
                version: ref.resourceVersion,
                name: source.name,
                mediaType: source.mediaType
              },
              source.bytes
            );
            if (manifest.digest !== ref.digest)
              throw new PeerTrustError('peer_sync_content_conflict', 409);
            const descriptor = this.descriptor(
              actor,
              grant,
              { name: manifest.name, mediaType: manifest.mediaType, digest: manifest.digest },
              recipient
            );
            const decision = await this.deps.policy.review(descriptor);
            if (!decision.allowed || decision.disposition !== 'fixed-copy')
              throw new PeerTrustError('peer_resource_denied');
            record = await this.deps.transfers.prepare({
              ownerId: actor.ownerId,
              pairingId: grant.pairingId,
              grantId: grant.id,
              sourceId: null,
              direction: 'outgoing',
              requestKey: key,
              manifest,
              descriptor,
              expiresAt: grant.expiresAt
            });
            for (const chunk of manifest.chunks) {
              await assert();
              await this.deps.transfers.putChunk(
                actor.ownerId,
                record.id,
                chunk.index,
                source.bytes.subarray(
                  chunk.index * manifest.chunkBytes,
                  chunk.index * manifest.chunkBytes + chunk.sizeBytes
                )
              );
            }
            record = await this.deps.transfers.verify(actor.ownerId, record.id);
          }
        }
        if (
          !record ||
          record.grantId !== grant.id ||
          (ref.transferId && record.id !== ref.transferId) ||
          !['verified', 'committed'].includes(record.state)
        )
          throw new PeerTrustError('peer_transfer_conflict', 409);
        await assert();
        if (path === '/v1/sync/content/chunk' && ref.index !== undefined)
          return this.deps.transfers.readChunk(actor.ownerId, record.id, ref.index);
        if (path === '/v1/sync/content/prepare' || path === '/v1/sync/content/status')
          return { transferId: record.id, manifest: record.manifest, expiresAt: record.expiresAt };
        throw new PeerTrustError('peer_operation_unavailable', 404);
      });
    return grant.sync.resourceKind === 'document'
      ? this.deps.documentAccess(actor, 'export', assert, transfer)
      : transfer();
  }
  async receive(
    actor: Actor,
    pair: PeerPair,
    grant: ContentGrant,
    ref: PeerSyncContentRef,
    token: string,
    assert: () => Promise<void>
  ) {
    const key = this.key(grant, ref);
    return this.deps.transfers.db.coordinate(
      `peer-sync-receive:${actor.ownerId}:${key}`,
      async () => {
        const body = { version: 1, pairingId: pair.id, grantId: grant.id, ...ref };
        const call = (operation: string, extra = {}, binary = false) =>
          this.deps.peer.call(
            pair,
            `/v1/sync/content/${operation}`,
            { ...body, ...extra },
            token,
            binary
          );
        await assert();
        const snap = PeerFileSnapshotViewSchema.parse(await call('prepare'));
        if (
          snap.manifest.resourceId !== ref.resourceId ||
          snap.manifest.sourceDeviceId !== pair.peerDeviceId ||
          snap.manifest.digest !== ref.digest ||
          snap.manifest.version !== ref.resourceVersion
        )
          throw new PeerTrustError('peer_transfer_conflict', 409);
        let record = await this.deps.transfers.prepare({
          ownerId: actor.ownerId,
          pairingId: pair.id,
          grantId: grant.id,
          sourceId: snap.transferId,
          direction: 'incoming',
          requestKey: key,
          manifest: snap.manifest,
          descriptor: this.descriptor(
            actor,
            grant,
            {
              name: snap.manifest.name,
              mediaType: snap.manifest.mediaType,
              digest: snap.manifest.digest
            },
            actor.ownerId
          ),
          expiresAt: snap.expiresAt
        });
        if (record.state !== 'committed') {
          for (const chunk of snap.manifest.chunks) {
            if (record.confirmed.includes(chunk.index)) continue;
            await assert();
            const bytes = await call(
              'chunk',
              { transferId: snap.transferId, index: chunk.index },
              true
            );
            if (!Buffer.isBuffer(bytes)) throw new PeerTrustError('peer_response_invalid', 502);
            await this.deps.transfers.putChunk(actor.ownerId, record.id, chunk.index, bytes);
          }
          await this.deps.transfers.verify(actor.ownerId, record.id);
          const guard = async () => {
            await assert();
            await call('status', { transferId: snap.transferId });
          };
          await guard();
          record = await this.deps.transfers.commit(actor.ownerId, record.id, guard);
        }
        await assert();
        if (!record.receipt) throw new PeerTrustError('peer_material_unavailable', 409);
        return {
          attachmentId: record.receipt.artifactId,
          contentDigest: record.manifest.digest,
          mediaType: record.manifest.mediaType,
          purpose: 'reference' as const
        };
      }
    );
  }
  async readContinuation(
    actor: Actor,
    material: { attachmentId: string },
    reference: RemoteRunContinuationRef
  ) {
    const opened = await this.deps.artifacts.open(actor.tenantId, material.attachmentId);
    if (
      opened.record.createdBy !== actor.userId ||
      opened.record.digest !== reference.snapshotDigest
    )
      throw new PeerTrustError('peer_resource_denied');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of opened.stream) {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) throw new PeerTrustError('peer_material_too_large', 413);
      chunks.push(Buffer.from(chunk));
    }
    const snapshot = readRemoteRunContinuation(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (JSON.stringify(remoteRunContinuationReference(snapshot)) !== JSON.stringify(reference))
      throw new PeerTrustError('run_continuation_boundary_mismatch');
    return snapshot;
  }
  private async importMemory(
    actor: Actor,
    pair: PeerPair,
    grant: ContentGrant,
    ref: PeerSyncContentRef,
    material: { attachmentId: string },
    assert: () => Promise<void>,
    targetScope?: MemoryScopeRef
  ) {
    const core = this.deps.memory?.();
    if (!core || !grant.sync?.allowImport) throw new PeerTrustError('peer_import_unavailable', 409);
    const scope = targetScope ?? { kind: 'personal' as const, id: actor.ownerId };
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          actor.ownerId,
          pair.peerDeviceId,
          ref.resourceId,
          ref.resourceVersion,
          ref.digest,
          scope
        ])
      )
      .digest('hex');
    const opened = await this.deps.artifacts.open(actor.tenantId, material.attachmentId);
    if (opened.record.createdBy !== actor.userId || opened.record.digest !== ref.digest)
      throw new PeerTrustError('peer_resource_denied');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of opened.stream) {
      size += chunk.length;
      if (size > 5 * 1024 * 1024) throw new PeerTrustError('peer_material_too_large', 413);
      chunks.push(Buffer.from(chunk));
    }
    const data = z
      .object({
        version: z.literal(1),
        resourceKind: z.literal('memory'),
        resourceId: id,
        revision: z.number().int().positive(),
        body: z.string().max(1000000),
        private: z.boolean(),
        enabled: z.boolean(),
        scope: memoryScopeRefSchema
      })
      .strict()
      .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (
      data.resourceId !== ref.resourceId ||
      data.revision !== ref.resourceVersion ||
      (data.private && scope.kind !== 'personal')
    )
      throw new PeerTrustError('peer_resource_denied');
    await assert();
    // Original memory owner allocates its new ID and rejects a nonempty destination with CAS.
    // An import starts disabled; enabling and future memory use remain original memory operations.
    const receipt = await core.save(
      { user: { id: actor.userId, tenantId: actor.tenantId } },
      {
        commandId: `peer-import:${key}`,
        scope,
        expectedRevision: 0,
        title: 'Imported memory',
        body: data.body,
        enabled: false,
        private: data.private
      }
    );
    await this.deps.replicas.engine.transaction([
      {
        sql: `INSERT INTO sync_independent_imports(owner_id,source_key,resource_id,source_device_id,source_resource_id,source_version,source_digest,resource_kind)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,source_key) DO UPDATE SET source_key=excluded.source_key WHERE resource_id=excluded.resource_id RETURNING resource_id`,
        params: [
          actor.ownerId,
          key,
          receipt.id,
          pair.peerDeviceId,
          ref.resourceId,
          String(ref.resourceVersion),
          ref.digest,
          'memory'
        ],
        expectRows: 1
      }
    ]);
    return { resourceId: receipt.id, resourceKind: 'memory' as const, scope, enabled: false };
  }
  async sessionSnapshot(actor: Actor, ref: PeerSyncContentRef, material: { attachmentId: string }) {
    const opened = await this.deps.artifacts.open(actor.tenantId, material.attachmentId);
    if (opened.record.createdBy !== actor.userId || opened.record.digest !== ref.digest)
      throw new PeerTrustError('peer_resource_denied');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of opened.stream) {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) throw new PeerTrustError('peer_material_too_large', 413);
      chunks.push(Buffer.from(chunk));
    }
    const source = sessionContentSnapshotSchema.parse(
      JSON.parse(Buffer.concat(chunks).toString('utf8'))
    );
    if (source.resourceId !== ref.resourceId || source.revision !== ref.resourceVersion)
      throw new PeerTrustError('peer_sync_content_conflict', 409);
    return source;
  }
  private async importSession(
    actor: Actor,
    pair: PeerPair,
    ref: PeerSyncContentRef,
    material: { attachmentId: string },
    assert: () => Promise<void>,
    attachments: readonly { sourceResourceId: string; attachmentId: string; digest: string }[]
  ) {
    const owner = this.deps.sessions;
    if (!owner) throw new PeerTrustError('peer_import_unavailable', 409);
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          actor.ownerId,
          pair.peerDeviceId,
          ref.resourceId,
          ref.resourceVersion,
          ref.digest,
          'session'
        ])
      )
      .digest('hex');
    const db = this.deps.replicas.engine;
    return db.coordinate(`peer-independent-import:${key}`, async () => {
      await assert();
      const source = await this.sessionSnapshot(actor, ref, material);
      const context = source.context.map((section) => ({
        ...section,
        ...(section.attachmentVersionIds?.length
          ? {
              attachmentVersionIds: section.attachmentVersionIds.map((sourceId) => {
                const attachment = attachments.find((item) => item.sourceResourceId === sourceId);
                const reference = source.contentRefs.find((item) => item.resourceId === sourceId);
                if (!attachment || attachment.digest !== reference?.digest)
                  throw new PeerTrustError('peer_sync_attachment_grant_required', 409);
                return attachment.attachmentId;
              })
            }
          : {})
      }));
      const prior = (
        await db.query(
          'SELECT resource_id FROM sync_independent_imports WHERE owner_id=? AND source_key=?',
          [actor.ownerId, key]
        )
      ).rows[0];
      if (prior) {
        const existing = await owner.store.getSession(
          { tenantId: actor.tenantId },
          String(prior.resource_id)
        );
        if (existing) {
          const origin = existing.importOrigin;
          if (
            existing.ownerType !== 'human' ||
            existing.ownerId !== actor.userId ||
            existing.lifecycle === 'tombstoned' ||
            origin?.sourceDeviceId !== pair.peerDeviceId ||
            origin.sourceSessionId !== ref.resourceId ||
            origin.sourceVersion !== ref.resourceVersion ||
            origin.sourceDigest !== ref.digest
          )
            throw new PeerTrustError('peer_import_conflict', 409);
          await assert();
          return { resourceId: existing.id, resourceKind: 'session' as const };
        }
      }
      const resourceId = prior ? String(prior.resource_id) : newEntityId();
      if (!prior)
        await db.query(
          'INSERT INTO sync_independent_imports(owner_id,source_key,resource_id,source_device_id,source_resource_id,source_version,source_digest,resource_kind) VALUES(?,?,?,?,?,?,?,?)',
          [
            actor.ownerId,
            key,
            resourceId,
            pair.peerDeviceId,
            ref.resourceId,
            String(ref.resourceVersion),
            ref.digest,
            'session'
          ]
        );
      await assert();
      await owner.store.createSession({
        sessionId: resourceId,
        tenantId: actor.tenantId,
        workspaceId: owner.workspaceId,
        ownerType: 'human',
        ownerId: actor.userId,
        title: source.title,
        now: new Date(),
        importOrigin: {
          version: 1,
          sourceDeviceId: pair.peerDeviceId,
          sourceSessionId: ref.resourceId,
          sourceVersion: ref.resourceVersion,
          sourceDigest: ref.digest,
          context
        }
      });
      return { resourceId, resourceKind: 'session' as const };
    });
  }
  async importResource(
    actor: Actor,
    pair: PeerPair,
    grant: ContentGrant,
    ref: PeerSyncContentRef,
    material: { attachmentId: string },
    projection: Record<string, unknown>,
    assert: () => Promise<void>,
    targetScope?: MemoryScopeRef,
    attachments: readonly { sourceResourceId: string; attachmentId: string; digest: string }[] = []
  ) {
    if (!grant.sync?.allowImport) throw new PeerTrustError('peer_import_not_authorized');
    if (grant.sync.resourceKind === 'session')
      return this.importSession(actor, pair, ref, material, assert, attachments);
    if (grant.sync.resourceKind === 'artifact')
      return { resourceId: material.attachmentId, resourceKind: 'artifact' as const };
    if (grant.sync.resourceKind === 'memory')
      return this.importMemory(actor, pair, grant, ref, material, assert, targetScope);
    if (grant.sync.resourceKind !== 'document')
      throw new PeerTrustError('peer_import_unavailable', 409);
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          actor.ownerId,
          pair.peerDeviceId,
          ref.resourceId,
          ref.resourceVersion,
          ref.digest
        ])
      )
      .digest('hex');
    const db = this.deps.replicas.engine;
    return this.deps.documentAccess(actor, 'create', assert, () =>
      db.coordinate(`peer-independent-import:${key}`, async () => {
        await assert();
        const prior = (
          await db.query(
            'SELECT resource_id FROM sync_independent_imports WHERE owner_id=? AND source_key=?',
            [actor.ownerId, key]
          )
        ).rows[0];
        const resourceId = prior ? String(prior.resource_id) : newEntityId();
        if (!prior)
          await db.query(
            'INSERT INTO sync_independent_imports(owner_id,source_key,resource_id,source_device_id,source_resource_id,source_version,source_digest,resource_kind) VALUES(?,?,?,?,?,?,?,?)',
            [
              actor.ownerId,
              key,
              resourceId,
              pair.peerDeviceId,
              ref.resourceId,
              String(ref.resourceVersion),
              ref.digest,
              'document'
            ]
          );
        const opened = await this.deps.artifacts.open(actor.tenantId, material.attachmentId);
        if (opened.record.createdBy !== actor.userId || opened.record.digest !== ref.digest)
          throw new PeerTrustError('peer_resource_denied');
        const chunks: Buffer[] = [];
        for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
        const content = Buffer.concat(chunks);
        const format = z
          .enum(['', 'pptx', 'docx', 'xlsx', 'pdf', 'markdown', 'text', 'code'])
          .parse(projection.format);
        const sourceName = z.string().max(500).parse(projection.sourceName);
        await assert();
        await this.deps.documents.commitBatch(actor, resourceId, {
          expectedVersion: 0,
          revision: {
            id: resourceId,
            version: 1,
            content,
            digest: documentDigest(content),
            format,
            sourceName
          },
          proposals: [],
          receipt: {
            key: `peer-import:${key}`,
            digest: documentDigest(content),
            response: { resourceId }
          }
        });
        return { resourceId, resourceKind: 'document' as const };
      })
    );
  }
}
