import { readRemoteRunContinuationRef, type RemoteRunContinuationRef } from '@keeco/agent-runtime';
import type { LocalPeerSyncContent } from './local-peer-sync-content.js';
import { z } from 'zod';
import {
  PeerCredentialSchema,
  PeerGrantViewSchema,
  PeerHelloSchema,
  type SessionContentReference,
  memoryScopeRefSchema
} from '@keeco/contracts';
import type { PeerConnectionsService, PeerSyncPort } from '@keeco/connections';
import {
  PeerTrustError,
  type PeerCertificate,
  type PeerGrant,
  type PeerPair
} from '@keeco/identity';
import {
  SyncError,
  SyncService,
  type SqlSyncReplicas,
  type SyncScope,
  type SyncSnapshotResult,
  type SyncReplicaStream
} from '@keeco/session';

const id = z.uuidv7().regex(/^[a-f0-9-]+$/);
const cursor = z.string().min(1).max(16000);
const wire = z
  .object({
    version: z.literal(1),
    pairingId: id,
    grantId: id,
    cursor: cursor.nullable().optional(),
    expected: cursor.nullable().optional()
  })
  .strict();
const local = z.object({ pairingId: id, grantId: id }).strict();
const item = z.object({ id }).catchall(z.unknown());
const snapshot = z
  .object({
    version: z.literal(1),
    snapshotId: z.string().min(1).max(500),
    items: z.array(item).max(32),
    cursor,
    complete: z.boolean()
  })
  .strict();
const incremental = z
  .object({
    version: z.literal(1),
    fromCursor: cursor,
    cursor,
    hasMore: z.boolean(),
    changes: z
      .array(
        z
          .object({
            kind: z.enum(['upsert', 'delete']),
            resourceId: id,
            version: z.string().min(1).max(200),
            digest: z.string().nullable(),
            item: item.optional(),
            deletedAt: z.string().optional()
          })
          .strict()
      )
      .max(32)
  })
  .strict();

type Actor = { tenantId: string; userId: string; ownerId: string };
export class LocalPeerSync implements PeerSyncPort {
  constructor(
    private readonly deps: {
      peer: PeerConnectionsService;
      content: LocalPeerSyncContent;
      replicas: SqlSyncReplicas;
      actor(): Promise<Actor | null>;
      prepareSelection?(actor: Actor, scope: NonNullable<PeerGrant['sync']>): Promise<void>;
      /** Original sync engine, state and domain adapters; only the grant's selection changes. */
      catalog(resourceKind: string): SyncService;
      reset(scope: SyncScope, checkpoint: string): Promise<unknown>;
      service(scope: NonNullable<PeerGrant['sync']>, binding: string): SyncService;
    }
  ) {}
  private async actor(token?: string) {
    const actor = await this.deps.actor();
    if (!actor || (token && (await this.deps.peer.trust.session(token)).ownerId !== actor.ownerId))
      throw new PeerTrustError('peer_local_auth_required', 401);
    return actor;
  }
  private scope(actor: Actor, scope: NonNullable<PeerGrant['sync']>): SyncScope {
    return {
      tenantId: actor.tenantId,
      principal: { type: 'user', id: actor.userId },
      resourceKind: scope.resourceKind,
      resourceId: ''
    };
  }
  async resources(token: string, resourceKind: string, after: string | null = null) {
    const actor = await this.actor(token);
    const kind = z
      .enum(['session', 'artifact', 'model-config', 'document', 'memory'])
      .parse(resourceKind);
    const result = await this.deps.catalog(kind).snapshotPage<{
      id: string;
      title?: string;
      name?: string;
      lifecycle?: string;
      status?: string;
      deleted?: boolean;
      sourceName?: string;
      modelId?: string;
    }>(
      {
        tenantId: actor.tenantId,
        principal: { type: 'user', id: actor.userId },
        resourceKind: kind,
        resourceId: ''
      },
      after
    );
    return {
      resources: result.page.items
        .filter((i) => i.lifecycle !== 'tombstoned' && i.status !== 'deleted' && !i.deleted)
        .map((i) => ({ id: i.id, name: i.title ?? i.name ?? i.sourceName ?? i.modelId ?? i.id })),
      hasMore: !result.complete,
      nextCursor: result.complete ? null : result.cursor
    };
  }
  async validateScope(token: string, scope: NonNullable<PeerGrant['sync']>) {
    const actor = await this.actor(token);
    const service = this.deps.service(scope, 'validation');
    const visible = new Set<string>();
    let cursor: string | null = null;
    for (let count = 0; count < 2; count++) {
      const result: SyncSnapshotResult<{
        id: string;
        lifecycle?: string;
        status?: string;
        deleted?: boolean;
      }> = await service.snapshotPage<{
        id: string;
        lifecycle?: string;
        status?: string;
        deleted?: boolean;
      }>(this.scope(actor, scope), cursor);
      for (const item of result.page.items)
        if (item.lifecycle !== 'tombstoned' && item.status !== 'deleted' && !item.deleted)
          visible.add(item.id);
      if (result.complete) break;
      cursor = result.cursor;
    }
    if (scope.resourceIds.some((id) => !visible.has(id)))
      throw new PeerTrustError('peer_sync_scope_unavailable');
  }
  async remote(
    deviceId: string,
    peer: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ): Promise<unknown> {
    if (!token) throw new PeerTrustError('peer_use_credential_required', 401);
    const contentRequest = path.startsWith('/v1/sync/content/');
    const request = contentRequest ? wire.passthrough().parse(body) : wire.parse(body);
    const grant = await this.deps.peer.authorization.authorize(
      deviceId,
      peer,
      token,
      deviceId,
      'resource.sync'
    );
    if (grant.id !== request.grantId || grant.pairingId !== request.pairingId || !grant.sync)
      throw new PeerTrustError('peer_resource_denied');
    const actor = await this.actor();
    await this.deps.prepareSelection?.(actor, grant.sync);
    if (contentRequest)
      return this.deps.content.remote(
        actor,
        deviceId,
        peer.deviceId,
        grant,
        path,
        body,
        async () => {
          const fresh = await this.deps.peer.authorization.authorize(
            deviceId,
            peer,
            token,
            deviceId,
            'resource.sync'
          );
          if (fresh.id !== grant.id || fresh.revision !== grant.revision)
            throw new PeerTrustError('peer_resource_denied');
        }
      );
    const service = this.deps.service(
      grant.sync,
      `${peer.fingerprint}:${grant.id}:${grant.revision}`
    );
    const scope = this.scope(actor, grant.sync);
    const checkpoint = `peer:${grant.id}`; // Existing sync checkpoint key, not a resource entity ID.
    try {
      if (path === '/v1/sync/validate') {
        const visible: string[] = [];
        let next: string | null = null;
        for (let page = 0; page < 2; page++) {
          const result: SyncSnapshotResult<{
            id: string;
            lifecycle?: string;
            status?: string;
            deleted?: boolean;
          }> = await service.snapshotPage(scope, next);
          for (const value of result.page.items)
            if (value.lifecycle !== 'tombstoned' && value.status !== 'deleted' && !value.deleted)
              visible.push(value.id);
          if (result.complete) break;
          next = result.cursor;
        }
        await this.deps.peer.authorization.authorize(
          deviceId,
          peer,
          token,
          deviceId,
          'resource.sync'
        );
        return { version: 1, resourceIds: visible };
      }
      if (path === '/v1/sync/snapshot') {
        const result = await service.snapshotPage(scope, request.cursor ?? null);
        // Recheck before any returned data or baseline can be used.
        await this.deps.peer.authorization.authorize(
          deviceId,
          peer,
          token,
          deviceId,
          'resource.sync'
        );
        return {
          version: 1,
          snapshotId: result.page.snapshotId,
          items: result.page.items,
          cursor: result.cursor,
          complete: result.complete
        };
      }
      if (path === '/v1/sync/incremental') {
        const result = await service.incrementalPage(scope, checkpoint);
        await this.deps.peer.authorization.authorize(
          deviceId,
          peer,
          token,
          deviceId,
          'resource.sync'
        );
        return {
          version: 1,
          fromCursor: result.stored,
          cursor: result.page.nextCursor ?? result.stored,
          hasMore: result.page.hasMore,
          changes: result.page.changes
        };
      }
      if (path === '/v1/sync/ack' && request.cursor) {
        const current = await service.status(scope, checkpoint);
        if (current.cursor === request.cursor) return { version: 1, outcome: 'committed' };
        return {
          version: 1,
          outcome: await service.commit(scope, checkpoint, request.expected ?? null, request.cursor)
        };
      }
      if (path === '/v1/sync/reset') {
        // A reset only drops this grant's checkpoint, never business resources or another peer.
        await this.deps.reset(scope, checkpoint);
        return { version: 1, outcome: 'rebuild' };
      }
      throw new PeerTrustError('peer_operation_unavailable', 404);
    } catch (error) {
      if (error instanceof SyncError) throw new PeerTrustError(`peer_${error.code}`, error.status);
      throw error;
    }
  }
  async continuation(
    ownerId: string,
    pairingId: string,
    input: RemoteRunContinuationRef,
    assert: () => Promise<void>
  ) {
    const reference = readRemoteRunContinuationRef(input);
    const actor = await this.actor();
    const pair = await this.deps.peer.trust.ownedByOwner(ownerId, pairingId);
    if (
      actor.ownerId !== ownerId ||
      pair.state !== 'paired' ||
      pair.peerDeviceId !== reference.sourceDeviceId ||
      pair.localDeviceId !== reference.targetDeviceId
    )
      throw new PeerTrustError('peer_resource_denied');
    const proof = await this.remoteGrant(pair, reference.sourceGrantId);
    if (
      !proof.scope.includeContent ||
      proof.scope.resourceKind !== 'session' ||
      !proof.scope.resourceIds.includes(reference.sourceSessionId)
    )
      throw new PeerTrustError('peer_resource_denied');
    await assert();
    const material = await this.deps.content.receive(
      actor,
      pair,
      proof.grant,
      {
        resourceId: reference.sourceSessionId,
        resourceVersion: Date.parse(reference.sealedAt),
        digest: reference.snapshotDigest,
        checkpointId: reference.checkpointId
      },
      proof.token,
      assert
    );
    const snapshot = await this.deps.content.readContinuation(actor, material, reference);
    const attachments = await this.attachmentMaterials(
      actor,
      pair,
      snapshot.contentRefs ?? [],
      false,
      assert
    );
    if (attachments.missing.length) throw new PeerTrustError('peer_material_pending', 503);
    await attachments.assert();
    return { snapshot, materials: attachments.materials };
  }
  private readonly negotiated = new Map<string, number>();
  private readonly useCredentials = new Map<
    string,
    { credential: z.infer<typeof PeerCredentialSchema>; deadlineMs: number }
  >();
  private async remoteGrant(pair: PeerPair, grantId: string) {
    const now = Date.now();
    for (const [id, at] of this.negotiated) if (at + 60000 <= now) this.negotiated.delete(id);
    if (!this.negotiated.has(pair.id)) {
      const hello = PeerHelloSchema.parse(
        await this.deps.peer.call(pair, '/v1/hello', {
          version: 1,
          capabilities: ['resource.sync']
        })
      );
      if (hello.deviceId !== pair.peerDeviceId || !hello.capabilities.includes('resource.sync'))
        throw new PeerTrustError('peer_capability_unavailable', 409);
      if (this.negotiated.size < 200) this.negotiated.set(pair.id, now);
    }
    const grants = z
      .array(PeerGrantViewSchema)
      .max(100)
      .parse(
        await this.deps.peer.call(pair, '/v1/grants', {
          version: 1,
          pairingId: pair.id,
          action: 'resource.sync'
        })
      );
    const grant = grants.find(
      (g) => g.id === grantId && !g.revoked && g.sync && g.resourceId === pair.peerDeviceId
    );
    if (!grant?.sync) throw new PeerTrustError('peer_grant_unavailable');
    const trustTime = await this.deps.peer.trust.time();
    const trustNowMs = Date.parse(trustTime);
    if (Date.parse(grant.expiresAt) <= trustNowMs) {
      await this.deps.peer.trust.checkpointExpiries?.([grant.expiresAt], trustTime);
      throw new PeerTrustError('peer_grant_unavailable');
    }
    const credentialDeadlineMs = (
      value: z.infer<typeof PeerCredentialSchema>,
      issuedAtMs: number
    ) =>
      value.lifetimeMs !== undefined ? issuedAtMs + value.lifetimeMs : Date.parse(value.expiresAt);
    const credentialKey = `${pair.id}:${grant.id}:${grant.revision}`;
    for (const [key, entry] of this.useCredentials)
      if (entry.deadlineMs <= trustNowMs + 1000) this.useCredentials.delete(key);
    let cached = this.useCredentials.get(credentialKey);
    let currentTrustTime = trustTime;
    let currentTrustNowMs = trustNowMs;
    if (!cached) {
      const requestTrustTime = await this.deps.peer.trust.time();
      const issuedAtMs = Date.parse(requestTrustTime);
      const credential = PeerCredentialSchema.parse(
        await this.deps.peer.call(pair, '/v1/credentials', {
          version: 1,
          pairingId: pair.id,
          grantId
        })
      );
      const deadlineMs = credentialDeadlineMs(credential, issuedAtMs);
      currentTrustTime = await this.deps.peer.trust.time();
      currentTrustNowMs = Date.parse(currentTrustTime);
      cached = { credential, deadlineMs };
    }
    const { credential, deadlineMs } = cached;
    if (deadlineMs <= currentTrustNowMs) {
      this.useCredentials.delete(credentialKey);
      if (
        credential.lifetimeMs === undefined &&
        Date.parse(credential.expiresAt) <= currentTrustNowMs
      ) {
        await this.deps.peer.trust.checkpointExpiries?.([credential.expiresAt], currentTrustTime);
      }
      throw new PeerTrustError('peer_credential_invalid');
    }
    if (
      credential.grantId !== grantId ||
      credential.resourceId !== pair.peerDeviceId ||
      credential.action !== 'resource.sync'
    )
      throw new PeerTrustError('peer_credential_invalid');
    if (!this.useCredentials.has(credentialKey) && this.useCredentials.size >= 200)
      this.useCredentials.delete(this.useCredentials.keys().next().value!);
    this.useCredentials.set(credentialKey, { credential, deadlineMs });
    return { grant, scope: grant.sync, token: credential.token };
  }
  private async attachmentMaterials(
    actor: Actor,
    pair: PeerPair,
    refs: readonly SessionContentReference[],
    independent: boolean,
    assert: () => Promise<void>
  ) {
    const materials: { sourceResourceId: string; attachmentId: string; digest: string }[] = [];
    const missing: SessionContentReference[] = [];
    const used = new Map<string, { token: string; ids: Set<string> }>();
    if (refs.length) {
      const grants = z.array(PeerGrantViewSchema).parse(
        await this.deps.peer.call(pair, '/v1/grants', {
          version: 1,
          pairingId: pair.id,
          action: 'resource.sync'
        })
      );
      for (const ref of refs) {
        await assert();
        const trustTime = await this.deps.peer.trust.trustTime();
        const nowMs = Date.parse(trustTime.effective);
        const matching = grants.filter(
          (grant) =>
            !grant.revoked &&
            grant.sync?.resourceKind === 'artifact' &&
            grant.sync.includeContent &&
            (!independent || grant.sync.allowImport) &&
            grant.sync.resourceIds.includes(ref.resourceId)
        );
        const expiredDeadlines = matching
          .filter((grant) => Date.parse(grant.expiresAt) <= nowMs)
          .map((grant) => grant.expiresAt);
        await this.deps.peer.trust.checkpointExpiries(expiredDeadlines, trustTime);
        const grant = matching.find((grant) => Date.parse(grant.expiresAt) > nowMs);
        if (!grant) {
          missing.push(ref);
          continue;
        }
        const proof = await this.remoteGrant(pair, grant.id);
        if (
          !proof.scope.includeContent ||
          proof.scope.resourceKind !== 'artifact' ||
          !proof.scope.resourceIds.includes(ref.resourceId) ||
          (independent && !proof.scope.allowImport)
        )
          throw new PeerTrustError('peer_resource_denied');
        const guard = assert;
        const material = await this.deps.content.receive(
          actor,
          pair,
          proof.grant,
          { resourceId: ref.resourceId, resourceVersion: ref.resourceVersion, digest: ref.digest },
          proof.token,
          guard
        );
        materials.push({
          sourceResourceId: ref.resourceId,
          attachmentId: material.attachmentId,
          digest: ref.digest
        });
        const prior = used.get(grant.id);
        if (prior) prior.ids.add(ref.resourceId);
        else used.set(grant.id, { token: proof.token, ids: new Set([ref.resourceId]) });
      }
    }
    return {
      materials,
      missing,
      assert: async () => {
        await assert();
        for (const [grantId, proof] of used) {
          const visible = z
            .object({ version: z.literal(1), resourceIds: z.array(id).max(32) })
            .strict()
            .parse(
              await this.deps.peer.call(
                pair,
                '/v1/sync/validate',
                { version: 1, pairingId: pair.id, grantId },
                proof.token
              )
            );
          if ([...proof.ids].some((id) => !visible.resourceIds.includes(id)))
            throw new PeerTrustError('peer_resource_denied');
        }
      }
    };
  }
  async execute(
    ownerId: string,
    action: 'grants' | 'pull' | 'read' | 'content' | 'import',
    input: unknown,
    assert: () => Promise<void>
  ): Promise<unknown> {
    await assert();
    if (action === 'grants') {
      const { pairingId } = local.omit({ grantId: true }).parse(input);
      const pair = await this.deps.peer.trust.ownedByOwner(ownerId, pairingId);
      if (pair.state !== 'paired') throw new PeerTrustError('peer_not_authorized');
      return z.array(PeerGrantViewSchema).parse(
        await this.deps.peer.call(pair, '/v1/grants', {
          version: 1,
          pairingId,
          action: 'resource.sync'
        })
      );
    }
    const parsed = local
      .extend({ resourceId: id.optional(), targetScope: memoryScopeRefSchema.optional() })
      .parse(input);
    const { pairingId, grantId } = parsed;
    const pair = await this.deps.peer.trust.ownedByOwner(ownerId, pairingId);
    if (pair.state !== 'paired') throw new PeerTrustError('peer_not_authorized');
    return this.deps.replicas.engine.coordinate(
      `peer-sync:${ownerId}:${pair.peerDeviceId}:${grantId}`,
      async () => {
        const proof = await this.remoteGrant(pair, grantId);
        const trust = this.deps.peer.trust;
        const now = await trust.time();
        if (Date.parse(proof.grant.expiresAt) <= Date.parse(now)) {
          await trust.checkpointExpiries?.([proof.grant.expiresAt], now);
          throw new PeerTrustError('peer_grant_unavailable');
        }
        const expiresAt = new Date(
          Math.min(
            Date.parse(proof.grant.expiresAt),
            Date.parse(now) + proof.scope.retentionSeconds * 1000
          )
        ).toISOString();
        let stream = await this.deps.replicas.ensure({
          ownerId,
          sourceDeviceId: pair.peerDeviceId,
          grantId,
          kind: proof.scope.resourceKind,
          expiresAt
        });
        const reload = async () =>
          (await this.deps.replicas.get(ownerId, pair.peerDeviceId, grantId))!;
        const call = (operation: string, extra: Record<string, unknown> = {}) =>
          this.deps.peer.call(
            pair,
            `/v1/sync/${operation}`,
            { version: 1, pairingId, grantId, ...extra },
            proof.token
          );
        const ack = async (state: SyncReplicaStream) => {
          if (!state.ackPending) return;
          const receipt = z
            .object({ version: z.literal(1), outcome: z.enum(['committed', 'stale']) })
            .strict()
            .parse(await call('ack', { cursor: state.cursor, expected: state.ackFrom }));
          if (receipt.outcome === 'stale') throw new PeerTrustError('peer_sync_gap', 409);
          await this.deps.replicas.acknowledged(state);
        };
        if (action === 'content' || action === 'import') {
          const values = await this.deps.replicas.read(stream, now);
          const projection = values.find(
            (value) => (value as { id?: unknown }).id === parsed.resourceId
          ) as Record<string, unknown> | undefined;
          if (!projection || !parsed.resourceId)
            throw new PeerTrustError('peer_sync_content_unavailable', 409);
          if (!proof.scope.includeContent) throw new PeerTrustError('peer_content_not_authorized');
          if (action === 'import' && !proof.scope.allowImport)
            throw new PeerTrustError('peer_import_not_authorized');
          const actor = await this.actor();
          if (actor.ownerId !== ownerId) throw new PeerTrustError('peer_resource_denied');
          const sourceDigest = String(projection.digest ?? '');
          let ref = {
            resourceId: parsed.resourceId,
            resourceVersion:
              stream.kind === 'artifact'
                ? 1
                : Number(
                    stream.kind === 'session'
                      ? projection.contentVersion
                      : stream.kind === 'memory'
                        ? projection.revision
                        : projection.version
                  ),
            digest: sourceDigest.startsWith('sha256:') ? sourceDigest : `sha256:${sourceDigest}`
          };
          if (stream.kind === 'memory' || stream.kind === 'session') {
            const described = z
              .object({
                resourceId: id,
                resourceVersion: z.number().int().positive(),
                digest: z.string().regex(/^sha256:[a-f0-9]{64}$/)
              })
              .strict()
              .parse(
                await call('content/describe', {
                  resourceId: ref.resourceId,
                  resourceVersion: ref.resourceVersion
                })
              );
            if (
              described.resourceId !== ref.resourceId ||
              described.resourceVersion !== ref.resourceVersion
            )
              throw new PeerTrustError('peer_sync_content_conflict', 409);
            ref = described;
          }
          const guard = async () => {
            await assert();
          };
          const material = await this.deps.content.receive(
            actor,
            pair,
            proof.grant,
            ref,
            proof.token,
            guard
          );
          const references =
            stream.kind === 'session'
              ? (await this.deps.content.sessionSnapshot(actor, ref, material)).contentRefs
              : [];
          const attachments = await this.attachmentMaterials(
            actor,
            pair,
            references,
            action === 'import',
            guard
          );
          await attachments.assert();
          if (action === 'content')
            return {
              sourceDeviceId: pair.peerDeviceId,
              resourceId: ref.resourceId,
              availability: attachments.missing.length ? 'missing-attachments' : 'content',
              material,
              attachments: attachments.materials,
              missingAttachments: attachments.missing
            };
          if (attachments.missing.length)
            throw new PeerTrustError('peer_sync_attachment_grant_required', 409);
          await this.remoteGrant(pair, grantId);
          const imported = await this.deps.content.importResource(
            actor,
            pair,
            proof.grant,
            ref,
            material,
            projection,
            attachments.assert,
            parsed.targetScope,
            attachments.materials
          );
          return {
            ...imported,
            source: { deviceId: pair.peerDeviceId, ...ref },
            independent: true
          };
        }
        if (action === 'read') {
          const visible = z
            .object({ version: z.literal(1), resourceIds: z.array(id).max(32) })
            .strict()
            .parse(await call('validate'));
          await assert();
          return {
            sourceDeviceId: pair.peerDeviceId,
            resourceKind: stream.kind,
            availability: 'metadata',
            items: (await this.deps.replicas.read(stream, now)).filter((value) =>
              visible.resourceIds.includes((value as { id: string }).id)
            )
          };
        }
        try {
          await ack(stream);
          stream = await reload();
          // One bounded page per invocation; restart resumes the stored page and original cursor.
          if (stream.phase === 'snapshot') {
            const page = snapshot.parse(await call('snapshot', { cursor: stream.snapshotCursor }));
            if (page.items.some((value) => !proof.scope.resourceIds.includes(value.id)))
              throw new PeerTrustError('peer_sync_scope_mismatch');
            await assert();
            await this.remoteGrant(pair, grantId);
            await this.deps.replicas.snapshot(stream, { ...page, expiresAt });
          } else {
            const page = incremental.parse(await call('incremental'));
            if (
              page.fromCursor !== stream.cursor ||
              page.changes.some(
                (change) =>
                  !proof.scope.resourceIds.includes(change.resourceId) ||
                  (change.kind === 'upsert' && change.item?.id !== change.resourceId)
              )
            )
              throw new PeerTrustError('peer_sync_gap', 409);
            await assert();
            await this.remoteGrant(pair, grantId);
            await this.deps.replicas.incremental(
              stream,
              page.changes.map(({ deletedAt, ...change }) => ({
                ...change,
                ...(deletedAt === undefined ? {} : { deletedAt })
              })),
              page.cursor,
              expiresAt
            );
          }
          stream = await reload();
          await ack(stream);
          return {
            replicaId: stream.id,
            phase: stream.phase,
            availability: stream.phase === 'active' ? 'metadata' : 'incomplete',
            sourceDeviceId: pair.peerDeviceId,
            resourceKind: stream.kind
          };
        } catch (error) {
          if (
            error instanceof PeerTrustError &&
            [
              'peer_sync_cursor_expired',
              'peer_sync_authorization_stale',
              'peer_sync_projection_stale',
              'peer_sync_gap',
              'peer_sync_cursor_unknown'
            ].includes(error.code)
          ) {
            await call('reset');
            await this.deps.replicas.rebuild(stream);
            return {
              replicaId: stream.id,
              phase: 'snapshot',
              availability: 'incomplete',
              reason: error.code
            };
          }
          throw error;
        }
      }
    );
  }
}
