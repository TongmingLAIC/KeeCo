import { z } from 'zod';
import {
  PeerCredentialSchema,
  PeerGrantViewSchema,
  PeerHelloSchema,
  PeerFileSnapshotViewSchema,
  handoffRecordSchema,
  handoffProofSchema
} from '@keeco/contracts';
import type { PeerConnectionsService, PeerHandoffPort } from '@keeco/connections';
import { PeerTrustError, type PeerCertificate, type PeerGrant } from '@keeco/identity';
import {
  ResumableMaterialTransfer,
  type ArtifactService,
  type MaterialPolicyPort
} from '@keeco/artifacts';
import type { SqlHandoffStore, HandoffRecord } from '@keeco/session';
import type { DocumentStore } from '@keeco/document';
import type { LocalResourceHandoff, HandoffKind } from './local-resource-handoff.js';

const recordSchema = handoffRecordSchema.transform((record): HandoffRecord => ({
  ...record,
  manifest: record.manifest
    ? {
        ...record.manifest,
        entries: record.manifest.entries.map(({ note, ...entry }) => ({
          ...entry,
          ...(note === undefined ? {} : { note })
        })),
        pendingIntents: record.manifest.pendingIntents.map(
          ({ authorizationGeneration, settled, ...intent }) => ({
            ...intent,
            ...(authorizationGeneration === undefined ? {} : { authorizationGeneration }),
            ...(settled === undefined ? {} : { settled })
          })
        )
      }
    : null
}));
const id = z.uuidv7();
const command = z.object({ pairingId: id, grantId: id, resourceId: id }).strict();
const wire = command
  .extend({
    version: z.literal(1),
    transferId: id.optional(),
    materialId: id.optional(),
    index: z.number().int().nonnegative().optional(),
    proof: handoffProofSchema.optional()
  })
  .strict();
const preparedSchema = z
  .object({ record: recordSchema, material: PeerFileSnapshotViewSchema })
  .strict();
const sealedSchema = z.object({ record: recordSchema, proof: handoffProofSchema }).strict();
type Actor = { ownerId: string; tenantId: string; userId: string };

/** Agent-only orchestration over the original peer credentials, material and resource owners. */
export class LocalPeerHandoff implements PeerHandoffPort {
  constructor(
    private readonly deps: {
      peer: PeerConnectionsService;
      store: SqlHandoffStore;
      handoff: LocalResourceHandoff;
      resourceHandoffs?: Partial<
        Record<
          HandoffKind,
          { handoff: LocalResourceHandoff; read(actor: Actor, id: string): Promise<unknown> }
        >
      >;
      documents: DocumentStore;
      documentAccess: import('@keeco/document').DocumentConsumerGuard;
      transfers: ResumableMaterialTransfer;
      artifacts: ArtifactService;
      policy: MaterialPolicyPort;
      actor(): Promise<Actor | null>;
      artifactRead?<T>(actor: Actor, id: string, task: () => Promise<T>): Promise<T>;
    }
  ) {}
  private resource(kind: HandoffKind) {
    if (kind === 'document')
      return {
        handoff: this.deps.handoff,
        read: (actor: Actor, id: string) => this.deps.documents.readDocument(actor, id, 0)
      };
    const resource = this.deps.resourceHandoffs?.[kind];
    if (!resource) throw new PeerTrustError('peer_capability_unavailable');
    return resource;
  }
  private async actor(ownerId?: string) {
    const actor = await this.deps.actor();
    if (!actor || (ownerId && ownerId !== actor.ownerId))
      throw new PeerTrustError('peer_resource_denied');
    return actor;
  }
  async validateScope(token: string, scope: NonNullable<PeerGrant['handoff']>) {
    const account = (await this.deps.peer.trust.session(token)).ownerId;
    const actor = await this.actor(account);
    for (const resourceId of scope.resourceIds) {
      const read = () => this.resource(scope.resourceKind).read(actor, resourceId);
      const validate = async () => {
        if ((await this.deps.peer.trust.session(token)).ownerId !== actor.ownerId)
          throw new PeerTrustError('peer_resource_denied');
      };
      if (scope.resourceKind === 'document')
        await this.deps.documentAccess(actor, 'read', validate, read);
      else await read();
    }
  }
  private descriptor(
    actor: Actor,
    grant: Pick<PeerGrant, 'expiresAt'>,
    recipient: string,
    record: HandoffRecord
  ) {
    return {
      tenantId: actor.tenantId,
      createdBy: actor.userId,
      name: `${record.resourceKind}-history.json`,
      mediaType: 'application/json',
      digest: record.manifest!.entries[0]!.digest!,
      purpose: 'reference' as const,
      recipients: [recipient],
      retentionUntil: grant.expiresAt
    };
  }
  private checkRecord(
    record: HandoffRecord,
    resourceId: string,
    source: string,
    target: string,
    kind: HandoffKind
  ) {
    for (const value of [
      record.transferId,
      record.resourceId,
      record.source.nodeId,
      record.target.nodeId
    ])
      if (!id.safeParse(value).success) throw new PeerTrustError('peer_handoff_mismatch', 409);
    if (
      !Number.isSafeInteger(record.epoch) ||
      record.epoch !== Math.max(record.source.epoch, record.target.epoch) + 1 ||
      !Number.isSafeInteger(record.finalRevision) ||
      record.finalRevision! < 1
    )
      throw new PeerTrustError('peer_handoff_mismatch', 409);
    if (
      record.resourceKind !== kind ||
      record.resourceId !== resourceId ||
      record.source.nodeId !== source ||
      record.target.nodeId !== target ||
      record.supersededBy ||
      !record.manifest ||
      record.manifest.entries.length < 1 ||
      record.manifest.entries[0]?.resourceId !== resourceId
    )
      throw new PeerTrustError('peer_handoff_mismatch', 409);
  }
  async remote(
    deviceId: string,
    peer: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ): Promise<unknown> {
    if (!token) throw new PeerTrustError('peer_use_credential_required', 401);
    const request = wire.parse(body);
    const grant = await this.deps.peer.authorization.authorize(
      deviceId,
      peer,
      token,
      deviceId,
      'resource.handoff'
    );
    if (
      grant.id !== request.grantId ||
      grant.pairingId !== request.pairingId ||
      !grant.handoff?.resourceIds.includes(request.resourceId)
    )
      throw new PeerTrustError('peer_resource_denied');
    const resourceKind = grant.handoff!.resourceKind;
    const resource = this.resource(resourceKind);
    const actor = await this.actor();
    const owner = { ...actor, pairingId: request.pairingId, grantId: grant.id };
    const readSource = <T>(task: () => Promise<T>) =>
      resourceKind === 'artifact' && this.deps.artifactRead
        ? this.deps.artifactRead(actor, request.resourceId, task)
        : task();
    const assert = async () => {
      const fresh = await this.deps.peer.authorization.authorize(
        deviceId,
        peer,
        token,
        deviceId,
        'resource.handoff'
      );
      if (fresh.id !== grant.id || fresh.revision !== grant.revision)
        throw new PeerTrustError('peer_resource_denied');
    };
    const work = () =>
      this.deps.transfers.db.coordinate(
        `peer-handoff-source:${actor.ownerId}:${request.resourceId}`,
        async () => {
          await assert();
          if (path === '/v1/handoff/prepare')
            return readSource(async () => {
              const prepared = await resource.handoff.prepare(
                owner,
                request.resourceId,
                peer.deviceId
              );
              await assert();
              const manifest = ResumableMaterialTransfer.manifest(
                {
                  sourceDeviceId: deviceId,
                  resourceId: request.resourceId,
                  path: `handoff/${prepared.record.transferId}`,
                  version: prepared.record.finalRevision!,
                  name: `${resourceKind}-history.json`,
                  mediaType: 'application/json'
                },
                Buffer.from(prepared.snapshot)
              );
              if (manifest.digest !== prepared.record.manifest?.entries[0]?.digest)
                throw new PeerTrustError('peer_handoff_mismatch', 409);
              const descriptor = this.descriptor(actor, grant, peer.deviceId, prepared.record);
              const decision = await this.deps.policy.review(descriptor);
              if (!decision.allowed || decision.disposition !== 'fixed-copy')
                throw new PeerTrustError('peer_resource_denied');
              let material = await this.deps.transfers.prepare({
                ownerId: actor.ownerId,
                pairingId: grant.pairingId,
                grantId: grant.id,
                sourceId: null,
                direction: 'outgoing',
                requestKey: `handoff:${prepared.record.transferId}:${grant.id}`,
                manifest,
                descriptor,
                expiresAt: grant.expiresAt
              });
              if (!['verified', 'committed'].includes(material.state)) {
                const bytes = Buffer.from(prepared.snapshot);
                for (const chunk of manifest.chunks) {
                  await assert();
                  if (!material.confirmed.includes(chunk.index))
                    await this.deps.transfers.putChunk(
                      actor.ownerId,
                      material.id,
                      chunk.index,
                      bytes.subarray(
                        chunk.index * manifest.chunkBytes,
                        chunk.index * manifest.chunkBytes + chunk.sizeBytes
                      )
                    );
                }
                material = await this.deps.transfers.verify(actor.ownerId, material.id);
              }
              await assert();
              return {
                record: prepared.record,
                material: {
                  transferId: material.id,
                  manifest: material.manifest,
                  expiresAt: material.expiresAt
                }
              };
            });
          if (!request.transferId && path === '/v1/handoff/status') {
            const rows = await this.deps.store.localResource(
              actor.tenantId,
              actor.userId,
              resourceKind,
              request.resourceId
            );
            const found = rows
              .filter(
                (row) =>
                  row.owner.role === 'source' &&
                  row.owner.pairingId === request.pairingId &&
                  row.record.source.nodeId === deviceId &&
                  row.record.target.nodeId === peer.deviceId
              )
              .at(-1);
            return { record: found?.record ?? null };
          }
          if (!request.transferId) throw new PeerTrustError('peer_request_invalid', 400);
          const record = await this.deps.store.read(request.transferId);
          const bound = await this.deps.store.localOwner(request.transferId);
          if (
            !record ||
            bound?.role !== 'source' ||
            bound.ownerId !== actor.ownerId ||
            bound.pairingId !== request.pairingId
          )
            throw new PeerTrustError('peer_resource_denied');
          if (path === '/v1/handoff/abort') {
            if (
              record.resourceKind !== resourceKind ||
              record.resourceId !== request.resourceId ||
              record.source.nodeId !== deviceId ||
              record.target.nodeId !== peer.deviceId
            )
              throw new PeerTrustError('peer_handoff_mismatch', 409);
            return { record: await resource.handoff.abort(record.transferId) };
          }
          this.checkRecord(record, request.resourceId, deviceId, peer.deviceId, resourceKind);
          if (path === '/v1/handoff/chunk') {
            if (!request.materialId || request.index === undefined)
              throw new PeerTrustError('peer_request_invalid', 400);
            const material = await this.deps.transfers.status(actor.ownerId, request.materialId);
            if (
              material.pairingId !== grant.pairingId ||
              material.grantId !== grant.id ||
              material.requestKey !== `handoff:${record.transferId}:${grant.id}` ||
              material.direction !== 'outgoing'
            )
              throw new PeerTrustError('peer_resource_denied');
            await assert();
            return readSource(async () => {
              await assert();
              const bytes = await this.deps.transfers.readChunk(
                actor.ownerId,
                material.id,
                request.index!
              );
              await assert();
              return bytes;
            });
          }
          if (path === '/v1/handoff/status') return { record };
          if (path === '/v1/handoff/seal') {
            await assert();
            return resource.handoff.seal(record.transferId);
          }
          if (path === '/v1/handoff/complete' && request.proof) {
            await assert();
            return { record: await resource.handoff.complete(record.transferId, request.proof) };
          }
          throw new PeerTrustError('peer_operation_unavailable', 404);
        }
      );
    return resourceKind === 'document' && path !== '/v1/handoff/abort'
      ? this.deps.documentAccess(
          actor,
          path === '/v1/handoff/status' ? 'read' : 'export',
          assert,
          work
        )
      : work();
  }
  async execute(
    ownerId: string,
    action: 'grants' | 'receive' | 'status' | 'abort',
    input: unknown,
    assert: () => Promise<void>
  ): Promise<unknown> {
    await assert();
    const parsed = (action === 'grants' ? command.pick({ pairingId: true }) : command).parse(input);
    const actor = await this.actor(ownerId);
    const pair = await this.deps.peer.trust.ownedByOwner(ownerId, parsed.pairingId);
    if (pair.state !== 'paired') throw new PeerTrustError('peer_not_authorized');
    const hello = PeerHelloSchema.parse(
      await this.deps.peer.call(pair, '/v1/hello', {
        version: 1,
        capabilities: ['resource.handoff']
      })
    );
    if (hello.deviceId !== pair.peerDeviceId || !hello.capabilities.includes('resource.handoff'))
      throw new PeerTrustError('peer_capability_unavailable');
    const grants = z.array(PeerGrantViewSchema).parse(
      await this.deps.peer.call(pair, '/v1/grants', {
        version: 1,
        pairingId: pair.id,
        action: 'resource.handoff'
      })
    );
    if (action === 'grants') return grants;
    const args = command.parse(parsed);
    const grant = grants.find(
      (g) =>
        g.id === args.grantId &&
        g.action === 'resource.handoff' &&
        g.resourceId === pair.peerDeviceId &&
        g.handoff?.resourceIds.includes(args.resourceId)
    );
    if (!grant) throw new PeerTrustError('peer_grant_unavailable');
    const resourceKind = grant.handoff!.resourceKind;
    const resource = this.resource(resourceKind);
    const credential = PeerCredentialSchema.parse(
      await this.deps.peer.call(pair, '/v1/credentials', {
        version: 1,
        pairingId: pair.id,
        grantId: grant.id
      })
    );
    if (
      credential.action !== 'resource.handoff' ||
      credential.resourceId !== pair.peerDeviceId ||
      credential.grantId !== grant.id
    )
      throw new PeerTrustError('peer_credential_invalid');
    const call = (operation: string, extra: Record<string, unknown> = {}, binary = false) =>
      this.deps.peer.call(
        pair,
        `/v1/handoff/${operation}`,
        { ...args, version: 1, ...extra },
        credential.token,
        binary
      );
    const owner = { ...actor, pairingId: pair.id, grantId: grant.id };
    const work = () =>
      this.deps.transfers.db.coordinate(
        `peer-handoff-target:${ownerId}:${args.resourceId}`,
        async () => {
          const local = (
            await this.deps.store.localResource(
              actor.tenantId,
              actor.userId,
              resourceKind,
              args.resourceId
            )
          ).find((r) => r.owner.role === 'target' && r.owner.pairingId === pair.id);
          if (action === 'status' || action === 'abort') {
            const remote = z
              .object({ record: recordSchema.nullable() })
              .strict()
              .parse(await call('status'));
            if (
              remote.record &&
              (remote.record.resourceKind !== resourceKind ||
                remote.record.resourceId !== args.resourceId ||
                remote.record.source.nodeId !== pair.peerDeviceId ||
                remote.record.target.nodeId !== pair.localDeviceId)
            )
              throw new PeerTrustError('peer_handoff_mismatch', 409);
            if (action === 'status') return { record: local?.record ?? remote.record };
            const transferId = local?.record.transferId ?? remote.record?.transferId;
            if (!transferId) throw new PeerTrustError('peer_handoff_unavailable', 404);
            const result = z
              .object({ record: recordSchema })
              .strict()
              .parse(await call('abort', { transferId }));
            if (result.record.phase !== 'aborted' || result.record.transferId !== transferId)
              throw new PeerTrustError('peer_handoff_mismatch', 409);
            return { record: local ? await resource.handoff.abort(transferId) : result.record };
          }
          const prepared = preparedSchema.parse(await call('prepare'));
          const { record, material } = prepared;
          this.checkRecord(
            record,
            args.resourceId,
            pair.peerDeviceId,
            pair.localDeviceId,
            resourceKind
          );
          if (
            material.manifest.digest !== record.manifest?.entries[0]?.digest ||
            material.manifest.resourceId !== record.resourceId ||
            material.manifest.sourceDeviceId !== pair.peerDeviceId ||
            material.manifest.version !== record.finalRevision ||
            material.manifest.path !== `handoff/${record.transferId}`
          )
            throw new PeerTrustError('peer_handoff_mismatch', 409);
          const guard = async () => {
            await assert();
            const status = z
              .object({ record: recordSchema })
              .strict()
              .parse(await call('status', { transferId: record.transferId }));
            this.checkRecord(
              status.record,
              args.resourceId,
              pair.peerDeviceId,
              pair.localDeviceId,
              resourceKind
            );
            if (
              status.record.phase === 'aborted' ||
              status.record.manifest?.digest !== record.manifest?.digest
            )
              throw new PeerTrustError('peer_handoff_mismatch', 409);
          };
          let incoming = await this.deps.transfers.prepare({
            ownerId,
            pairingId: pair.id,
            grantId: grant.id,
            sourceId: material.transferId,
            direction: 'incoming',
            requestKey: `handoff:${record.transferId}:${grant.id}`,
            manifest: material.manifest,
            descriptor: this.descriptor(actor, grant, actor.ownerId, record),
            expiresAt: material.expiresAt
          });
          if (incoming.state !== 'committed') {
            for (const chunk of material.manifest.chunks) {
              if (incoming.confirmed.includes(chunk.index)) continue;
              await assert();
              const bytes = await call(
                'chunk',
                {
                  transferId: record.transferId,
                  materialId: material.transferId,
                  index: chunk.index
                },
                true
              );
              if (!Buffer.isBuffer(bytes)) throw new PeerTrustError('peer_response_invalid', 502);
              await this.deps.transfers.putChunk(ownerId, incoming.id, chunk.index, bytes);
            }
            await this.deps.transfers.verify(ownerId, incoming.id);
            incoming = await this.deps.transfers.commit(ownerId, incoming.id, guard);
          }
          if (!incoming.receipt) throw new PeerTrustError('peer_material_unavailable', 409);
          const opened = await this.deps.artifacts.open(
            actor.tenantId,
            incoming.receipt.artifactId
          );
          if (
            opened.record.createdBy !== actor.userId ||
            opened.record.digest !== material.manifest.digest
          )
            throw new PeerTrustError('peer_resource_denied');
          const bytes: Buffer[] = [];
          let size = 0;
          for await (const part of opened.stream) {
            size += part.length;
            if (size > 32 * 1024 * 1024) throw new PeerTrustError('peer_material_too_large', 413);
            bytes.push(Buffer.from(part));
          }
          await guard();
          const boundOwner = await this.deps.store.localOwner(record.transferId);
          const migrationOwner = boundOwner ? { ...owner, grantId: boundOwner.grantId } : owner;
          await resource.handoff.stage(
            migrationOwner,
            record,
            Buffer.concat(bytes).toString('utf8')
          );
          const seal = sealedSchema.parse(await call('seal', { transferId: record.transferId }));
          this.checkRecord(
            seal.record,
            args.resourceId,
            pair.peerDeviceId,
            pair.localDeviceId,
            resourceKind
          );
          await guard();
          const activated = await resource.handoff.activate(
            migrationOwner,
            seal.record,
            seal.proof
          );
          const completed = z
            .object({ record: recordSchema })
            .strict()
            .parse(await call('complete', { transferId: record.transferId, proof: seal.proof }));
          if (
            completed.record.transferId !== record.transferId ||
            completed.record.phase !== 'completed'
          )
            throw new PeerTrustError('peer_handoff_mismatch', 409);
          await resource.handoff.complete(activated.transferId, seal.proof);
          await assert();
          return {
            transferId: record.transferId,
            resourceId: record.resourceId,
            phase: 'completed',
            epoch: activated.epoch
          };
        }
      );
    return resourceKind === 'document' && action !== 'abort'
      ? this.deps.documentAccess(actor, action === 'receive' ? 'create' : 'read', assert, work)
      : work();
  }
}
