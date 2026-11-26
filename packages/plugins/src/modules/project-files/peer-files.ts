import { basename } from 'node:path';
import type { Plugin } from '@keeco/cordis';
import { peerFileNativeTools, type PeerFileAuthority } from './peer-tools.js';
import { ownBuiltinTools } from '../owned-tools.js';
import type { BuiltinToolContribution } from '../types.js';
import { z } from 'zod';
import {
  ResumableMaterialTransfer,
  type ResumableMaterialRecord,
  type MaterialDescriptor,
  type MaterialPolicyPort
} from '@keeco/artifacts';
import { PeerTrustError, type PeerCertificate, type PeerGrant } from '@keeco/identity';
import type { PeerConnectionsService, PeerFilePort } from '@keeco/connections';
import {
  PeerFileLocalListSchema,
  PeerFileListSchema,
  PeerFileReceiveSchema,
  PeerTransferRefSchema,
  PeerFileWireSchema,
  PeerFileListWireSchema,
  PeerFileSnapshotSchema,
  PeerFileChunkSchema,
  PeerFileSnapshotRefSchema,
  PeerHelloSchema,
  PeerFileSnapshotViewSchema,
  PeerFileListViewSchema,
  PeerGrantViewSchema,
  PeerCredentialSchema,
  PeerFilePrefixSchema,
  type PeerTransferView
} from '@keeco/contracts';
import { allowedCodePath, type LocalCodeFiles } from './local-files.js';
import type { ProjectActor, SqliteProjects } from '../sessions/index.js';

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new PeerTrustError('peer_request_invalid', 400);
  return result.data;
}
const inside = (prefix: string, path: string) =>
  !prefix || path === prefix || path.startsWith(prefix + '/');
type Actor = ProjectActor & { ownerId: string };
export interface PeerFileExecution {
  readonly actor: Actor;
  readonly sessionId: string;
  readonly requestKey: string;
  readonly signal: AbortSignal;
  assert(): Promise<void>;
}
export interface PeerFilesOptions {
  peer: PeerConnectionsService;
  transfers: ResumableMaterialTransfer;
  policy: MaterialPolicyPort;
  actor(): Promise<Actor | null>;
  files(): LocalCodeFiles | undefined;
  projects: Pick<SqliteProjects, 'get' | 'list'>;
}

/** File adapter over the original project, identity and material owners. No remote filesystem roots. */
export class PeerFiles implements PeerFilePort {
  private readonly jobs = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private closed = false;
  constructor(private readonly options: PeerFilesOptions) {}
  private async actor(token?: string) {
    const actor = await this.options.actor();
    if (
      !actor ||
      (token && (await this.options.peer.trust.session(token)).ownerId !== actor.ownerId)
    )
      throw new PeerTrustError('peer_local_auth_required', 401);
    return actor;
  }
  private files() {
    const files = this.options.files();
    if (!files) throw new PeerTrustError('peer_files_unavailable', 503);
    return files;
  }
  private async project(actor: Actor, projectId: string) {
    const files = this.files();
    await files.validateAccess(actor, projectId);
    if ((await files.ownerId(actor, projectId)) !== actor.ownerId)
      throw new PeerTrustError('peer_resource_denied');
    const project = await this.options.projects.get(actor, projectId);
    if (project.lifecycle !== 'active' || !project.localFolder)
      throw new PeerTrustError('peer_resource_denied');
    return files;
  }
  async validateScope(token: string, scope: { projectId: string; pathPrefix: string }) {
    parse(PeerFilePrefixSchema, scope.pathPrefix);
    const actor = await this.actor(token);
    const files = await this.project(actor, scope.projectId);
    if (scope.pathPrefix && !allowedCodePath(scope.pathPrefix))
      throw new PeerTrustError('peer_resource_denied');
    await files.list(actor, scope.projectId, scope.pathPrefix);
    const review = await this.options.policy.review(
      this.descriptor(
        actor,
        { name: 'file', mediaType: 'application/octet-stream', digest: 'sha256:' + '0'.repeat(64) },
        actor.ownerId
      )
    );
    if (!review.allowed || review.disposition !== 'fixed-copy')
      throw new PeerTrustError('peer_resource_denied');
  }
  private descriptor(
    actor: Actor,
    file: { name: string; mediaType: string; digest: string },
    recipient: string
  ): MaterialDescriptor {
    return {
      tenantId: actor.tenantId,
      createdBy: actor.userId,
      name: file.name,
      mediaType: file.mediaType,
      digest: file.digest,
      purpose: 'reference',
      recipients: [recipient],
      retentionUntil: new Date(Date.now() + 86400_000).toISOString()
    };
  }
  private view(r: ResumableMaterialRecord): PeerTransferView {
    return {
      id: r.id,
      pairingId: r.pairingId,
      name: r.manifest.name,
      path: r.manifest.path,
      version: r.manifest.version,
      sizeBytes: r.manifest.sizeBytes,
      receivedBytes: r.confirmed.reduce((n, i) => n + (r.manifest.chunks[i]?.sizeBytes ?? 0), 0),
      state: r.state,
      error: r.error,
      artifactId: r.receipt?.artifactId ?? null,
      ...(r.receipt
        ? {
            material: {
              attachmentId: r.receipt.artifactId,
              contentDigest: r.manifest.digest,
              mediaType: r.manifest.mediaType,
              purpose: r.descriptor.purpose
            }
          }
        : {}),
      expiresAt: r.expiresAt
    };
  }
  private async visible(execution: PeerFileExecution, pairingId: string) {
    await this.assertExecution(execution);
    const pair = await this.options.peer.trust.ownedByOwner(execution.actor.ownerId, pairingId);
    if (pair.state !== 'paired') throw new PeerTrustError('peer_not_authorized');
    const hello = parse(
      PeerHelloSchema,
      await this.options.peer.call(pair, '/v1/hello', {
        version: 1,
        capabilities: ['project.files.read', 'material.transfer']
      })
    );
    if (
      hello.deviceId !== pair.peerDeviceId ||
      !['project.files.read', 'material.transfer'].every((c) =>
        hello.capabilities.includes(c as 'project.files.read' | 'material.transfer')
      )
    )
      throw new PeerTrustError('peer_capability_unavailable', 409);
    const grants = parse(
      z.array(PeerGrantViewSchema).max(100),
      await this.options.peer.call(pair, '/v1/grants', {
        version: 1,
        pairingId,
        action: 'project.files.read'
      })
    );
    return {
      pair,
      grants: grants.filter(
        (g) =>
          g.action === 'project.files.read' &&
          g.scope &&
          g.resourceId === pair.peerDeviceId &&
          !g.revoked
      )
    };
  }
  private async credential(execution: PeerFileExecution, pairingId: string, grantId: string) {
    const { pair, grants } = await this.visible(execution, pairingId);
    const grant = grants.find((g) => g.id === grantId);
    if (!grant) throw new PeerTrustError('peer_grant_unavailable');
    const credential = parse(
      PeerCredentialSchema,
      await this.options.peer.call(pair, '/v1/credentials', { version: 1, pairingId, grantId })
    );
    if (
      credential.grantId !== grantId ||
      credential.resourceId !== pair.peerDeviceId ||
      credential.action !== 'project.files.read'
    )
      throw new PeerTrustError('peer_response_invalid', 502);
    return {
      pair,
      grant,
      credential,
      body: { version: 1 as const, pairingId, grantId, resourceId: pair.peerDeviceId }
    };
  }
  async local(token: string, action: string, input: unknown): Promise<unknown> {
    const actor = await this.actor(token);
    switch (action) {
      case 'files-projects': {
        parse(z.strictObject({}), input);
        const result = await this.options.projects.list(actor);
        return {
          available: !!this.options.files(),
          projects: result.projects
            .filter((p) => p.lifecycle === 'active' && p.localFolder)
            .map((p) => ({ id: p.id, name: p.name }))
        };
      }
      case 'files-local-list': {
        const i = parse(PeerFileLocalListSchema, input);
        const files = await this.project(actor, i.projectId);
        return files.list(actor, i.projectId, i.prefix);
      }
      default:
        throw new PeerTrustError('peer_operation_unavailable', 404);
    }
  }
  private async assertExecution(execution: PeerFileExecution) {
    execution.signal.throwIfAborted();
    await execution.assert();
    const local = await this.actor();
    if (
      local.ownerId !== execution.actor.ownerId ||
      local.tenantId !== execution.actor.tenantId ||
      local.userId !== execution.actor.userId
    )
      throw new PeerTrustError('peer_resource_denied');
  }
  private async record(execution: PeerFileExecution, id: string) {
    await this.assertExecution(execution);
    const record = await this.options.transfers.status(execution.actor.ownerId, id);
    if (record.direction !== 'incoming' || record.descriptor.sessionId !== execution.sessionId)
      throw new PeerTrustError('peer_resource_denied');
    return record;
  }
  /** Agent execution only. No browser token or model-supplied identity enters this boundary. */
  async execute(execution: PeerFileExecution, action: string, input: unknown): Promise<unknown> {
    await this.assertExecution(execution);
    const actor = execution.actor;
    switch (action) {
      case 'files-devices': {
        parse(z.strictObject({}), input);
        return (await this.options.peer.trust.pairsForOwner(actor.ownerId))
          .filter((p) => p.state === 'paired')
          .map((p) => ({ pairingId: p.id, deviceId: p.peerDeviceId, label: p.label }));
      }
      case 'files-grants': {
        const i = parse(z.strictObject({ pairingId: z.uuidv7() }), input);
        return (await this.visible(execution, i.pairingId)).grants;
      }
      case 'files-list': {
        const i = parse(PeerFileListSchema, input);
        const remote = await this.credential(execution, i.pairingId, i.grantId);
        if (!inside(remote.grant.scope!.pathPrefix, i.prefix))
          throw new PeerTrustError('peer_resource_denied');
        return parse(
          PeerFileListViewSchema,
          await this.options.peer.call(
            remote.pair,
            '/v1/files/list',
            { ...remote.body, prefix: i.prefix },
            remote.credential.token
          )
        );
      }
      case 'files-receive': {
        const i = parse(PeerFileReceiveSchema, input);
        const existing = await this.options.transfers.find(
          actor.ownerId,
          i.pairingId,
          'incoming',
          i.requestKey
        );
        if (existing) {
          if (
            existing.grantId !== i.grantId ||
            existing.manifest.path !== i.path ||
            existing.descriptor.sessionId !== execution.sessionId
          )
            throw new PeerTrustError('peer_transfer_conflict', 409);
          await this.start(execution, existing);
          return this.view(await this.record(execution, existing.id));
        }
        const remote = await this.credential(execution, i.pairingId, i.grantId);
        const snap = parse(
          PeerFileSnapshotViewSchema,
          await this.options.peer.call(
            remote.pair,
            '/v1/files/snapshot',
            { ...remote.body, path: i.path, requestKey: i.requestKey },
            remote.credential.token
          )
        );
        if (
          snap.manifest.sourceDeviceId !== remote.pair.peerDeviceId ||
          snap.manifest.resourceId !== remote.grant.scope!.projectId ||
          snap.manifest.path !== i.path ||
          !inside(remote.grant.scope!.pathPrefix, i.path)
        )
          throw new PeerTrustError('peer_response_invalid', 502);
        const descriptor = {
          ...this.descriptor(actor, snap.manifest, actor.ownerId),
          sessionId: execution.sessionId
        };
        await this.assertExecution(execution);
        // Never copy external fields into target tenant/creator authority.
        const r = await this.options.transfers.prepare({
          ownerId: actor.ownerId,
          pairingId: i.pairingId,
          grantId: i.grantId,
          sourceId: snap.transferId,
          direction: 'incoming',
          requestKey: i.requestKey,
          manifest: snap.manifest,
          descriptor,
          expiresAt: snap.expiresAt
        });
        await this.start(execution, r);
        return this.view(await this.record(execution, r.id));
      }
      case 'transfer-list':
        parse(z.strictObject({}), input);
        return (await this.options.transfers.list(actor.ownerId))
          .filter(
            (r) => r.direction === 'incoming' && r.descriptor.sessionId === execution.sessionId
          )
          .map((r) => this.view(r));
      case 'transfer-resume': {
        const i = parse(PeerTransferRefSchema, input);
        const r = await this.record(execution, i.transferId);
        await this.start(execution, r);
        return this.view(await this.record(execution, r.id));
      }
      case 'transfer-abort': {
        const i = parse(PeerTransferRefSchema, input);
        await this.record(execution, i.transferId);
        const job = this.jobs.get(i.transferId);
        job?.abort.abort();
        await job?.done;
        return this.view(await this.options.transfers.abort(actor.ownerId, i.transferId));
      }
      default:
        throw new PeerTrustError('peer_operation_unavailable', 404);
    }
  }
  private async start(execution: PeerFileExecution, r: ResumableMaterialRecord) {
    if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
    if (r.direction !== 'incoming') throw new PeerTrustError('peer_resource_denied');
    if (r.state === 'committed') return;
    if (this.jobs.has(r.id)) throw new PeerTrustError('peer_transfer_busy', 429);
    if (this.jobs.size >= 2) throw new PeerTrustError('peer_transfer_busy', 429);
    const abort = new AbortController();
    const done = this.receive(execution, r, AbortSignal.any([abort.signal, execution.signal]))
      .catch(async (error) => {
        await this.options.transfers
          .setState(
            r.ownerId,
            r.id,
            'paused',
            error instanceof PeerTrustError
              ? error.code
              : typeof error?.code === 'string'
                ? error.code
                : 'peer_transfer_failed'
          )
          .catch(() => {});
      })
      .finally(() => this.jobs.delete(r.id));
    this.jobs.set(r.id, { abort, done });
    await done;
  }
  private async receive(
    execution: PeerFileExecution,
    r: ResumableMaterialRecord,
    signal: AbortSignal
  ) {
    let remote = await this.credential(execution, r.pairingId, r.grantId);
    const guard = async () => {
      signal.throwIfAborted();
      await this.assertExecution(execution);
      if (
        (await this.options.peer.trust.ownedByOwner(execution.actor.ownerId, r.pairingId)).state !==
        'paired'
      )
        throw new PeerTrustError('peer_not_authorized');
      if (Date.parse(remote.credential.expiresAt) < Date.now() + 1000)
        remote = await this.credential(execution, r.pairingId, r.grantId);
    };
    await guard();
    const source = parse(
      PeerFileSnapshotViewSchema,
      await this.options.peer.call(
        remote.pair,
        '/v1/files/status',
        { ...remote.body, transferId: r.sourceId },
        remote.credential.token
      )
    );
    if (JSON.stringify(source.manifest) !== JSON.stringify(r.manifest))
      throw new PeerTrustError('peer_transfer_conflict', 409);
    if (!['verified', 'committing'].includes(r.state)) {
      await this.options.transfers.setState(r.ownerId, r.id, 'transferring');
      for (const chunk of r.manifest.chunks) {
        await guard();
        if (r.confirmed.includes(chunk.index)) continue;
        const bytes = await this.options.peer.call(
          remote.pair,
          '/v1/files/chunk',
          { ...remote.body, transferId: r.sourceId, index: chunk.index },
          remote.credential.token,
          true,
          signal
        );
        await guard();
        if (!Buffer.isBuffer(bytes)) throw new PeerTrustError('peer_response_invalid', 502);
        await this.options.transfers.putChunk(r.ownerId, r.id, chunk.index, bytes);
      }
      await this.options.transfers.verify(r.ownerId, r.id);
    }
    // Revalidate source grant at commit, rather than treating verified bytes as approval.
    await guard();
    await this.options.peer.call(
      remote.pair,
      '/v1/files/status',
      { ...remote.body, transferId: r.sourceId },
      remote.credential.token
    );
    await this.options.transfers.commit(r.ownerId, r.id, guard);
  }
  async remote(
    deviceId: string,
    peer: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ): Promise<unknown> {
    if (!token) throw new PeerTrustError('peer_use_credential_required', 401);
    const schema =
      path === '/v1/files/list'
        ? PeerFileListWireSchema
        : path === '/v1/files/snapshot'
          ? PeerFileSnapshotSchema
          : path === '/v1/files/chunk'
            ? PeerFileChunkSchema
            : PeerFileSnapshotRefSchema;
    const i = parse(schema as z.ZodType<Record<string, unknown>>, body);
    const access = parse(PeerFileWireSchema, {
      version: i.version,
      pairingId: i.pairingId,
      resourceId: i.resourceId,
      grantId: i.grantId
    });
    const grant = await this.options.peer.authorization.authorize(
      deviceId,
      peer,
      token,
      deviceId,
      'project.files.read'
    );
    if (
      access.resourceId !== deviceId ||
      access.grantId !== grant.id ||
      access.pairingId !== grant.pairingId ||
      !grant.scope
    )
      throw new PeerTrustError('peer_resource_denied');
    const actor = await this.actor();
    const files = await this.project(actor, grant.scope.projectId);
    const review = await this.options.policy.review(
      this.descriptor(
        actor,
        { name: 'file', mediaType: 'application/octet-stream', digest: 'sha256:' + '0'.repeat(64) },
        peer.deviceId
      )
    );
    if (!review.allowed || review.disposition !== 'fixed-copy')
      throw new PeerTrustError('peer_resource_denied');
    if (path === '/v1/files/list') {
      const prefix = String(i.prefix);
      if (!inside(grant.scope.pathPrefix, prefix)) throw new PeerTrustError('peer_resource_denied');
      const listing = await files.list(actor, grant.scope.projectId, prefix);
      let length = Buffer.byteLength(JSON.stringify({ prefix, truncated: true, entries: [] }));
      const entries = [];
      for (const entry of listing.entries) {
        const next = Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (length + next > 60000) break;
        entries.push(entry);
        length += next;
      }
      return {
        ...listing,
        entries,
        truncated: listing.truncated || entries.length < listing.entries.length
      };
    }
    if (path === '/v1/files/snapshot')
      return this.snapshot(
        actor,
        grant,
        deviceId,
        peer.deviceId,
        String(i.path),
        String(i.requestKey),
        async () => {
          await this.options.peer.authorization.authorize(
            deviceId,
            peer,
            token,
            deviceId,
            'project.files.read'
          );
        }
      );
    const r = await this.options.transfers.status(actor.ownerId, String(i.transferId));
    if (
      r.direction !== 'outgoing' ||
      r.pairingId !== grant.pairingId ||
      r.grantId !== grant.id ||
      r.manifest.resourceId !== grant.scope.projectId ||
      !inside(grant.scope.pathPrefix, r.manifest.path) ||
      r.state !== 'verified' ||
      (await this.deadlineExpired(r.expiresAt))
    )
      throw new PeerTrustError('peer_resource_denied');
    if (path === '/v1/files/status')
      return { transferId: r.id, manifest: r.manifest, expiresAt: r.expiresAt };
    if (path === '/v1/files/chunk')
      return this.options.transfers.readChunk(actor.ownerId, r.id, Number(i.index));
    throw new PeerTrustError('peer_operation_unavailable', 404);
  }
  private async deadlineExpired(deadline: string): Promise<boolean> {
    const trust = this.options.peer.trust;
    const now = await trust.time();
    if (Date.parse(deadline) > Date.parse(now)) return false;
    await trust.checkpointExpiries?.([deadline], now);
    return true;
  }

  private async snapshot(
    actor: Actor,
    grant: PeerGrant,
    deviceId: string,
    recipient: string,
    filePath: string,
    requestKey: string,
    assert: () => Promise<void>
  ) {
    if (!grant.scope) throw new PeerTrustError('peer_resource_denied');
    await assert();
    const files = await this.project(actor, grant.scope.projectId);
    const review = await this.options.policy.review(
      this.descriptor(
        actor,
        { name: 'file', mediaType: 'application/octet-stream', digest: 'sha256:' + '0'.repeat(64) },
        recipient
      )
    );
    if (!review.allowed || review.disposition !== 'fixed-copy')
      throw new PeerTrustError('peer_resource_denied');
    if (!inside(grant.scope.pathPrefix, filePath)) throw new PeerTrustError('peer_resource_denied');
    const existing = await this.options.transfers.find(
      actor.ownerId,
      grant.pairingId,
      'outgoing',
      requestKey
    );
    if (existing) {
      if (existing.manifest.path !== filePath || existing.grantId !== grant.id)
        throw new PeerTrustError('peer_transfer_conflict', 409);
      if (existing.state === 'verified') {
        if (await this.deadlineExpired(existing.expiresAt))
          throw new PeerTrustError('peer_resource_denied');
        return {
          transferId: existing.id,
          manifest: existing.manifest,
          expiresAt: existing.expiresAt
        };
      }
      if (existing.state === 'aborted') throw new PeerTrustError('peer_resource_denied');
    }
    const source = await files.readBytes(
      actor,
      grant.scope.projectId,
      filePath,
      existing?.manifest.version
    );
    const manifest = ResumableMaterialTransfer.manifest(
      {
        sourceDeviceId: deviceId,
        resourceId: grant.scope.projectId,
        path: filePath,
        version: source.file.version,
        name: basename(filePath),
        mediaType: 'application/octet-stream'
      },
      source.bytes
    );
    const r = await this.options.transfers.prepare({
      ownerId: actor.ownerId,
      pairingId: grant.pairingId,
      grantId: grant.id,
      sourceId: null,
      direction: 'outgoing',
      requestKey: requestKey,
      manifest,
      descriptor: existing?.descriptor ?? this.descriptor(actor, manifest, recipient),
      expiresAt:
        existing?.expiresAt ??
        new Date(Math.min(Date.parse(grant.expiresAt), Date.now() + 86400_000)).toISOString()
    });
    for (const c of manifest.chunks) {
      await assert();
      await this.options.transfers.putChunk(
        actor.ownerId,
        r.id,
        c.index,
        source.bytes.subarray(
          c.index * manifest.chunkBytes,
          c.index * manifest.chunkBytes + c.sizeBytes
        )
      );
    }
    await this.options.transfers.verify(actor.ownerId, r.id);
    return { transferId: r.id, manifest, expiresAt: r.expiresAt };
  }
  /** Trusted task preparation, using the same source grant and snapshot owner as P2. */
  async prepareDelegation(
    execution: PeerFileExecution,
    pairingId: string,
    grantId: string,
    path: string
  ) {
    const assert = async () => {
      await this.assertExecution(execution);
      const pair = await this.options.peer.trust.ownedByOwner(execution.actor.ownerId, pairingId);
      const grant = (await this.options.peer.authorization.grants(pairingId)).find(
        (g) => g.id === grantId
      );
      if (
        pair.state !== 'paired' ||
        !grant ||
        grant.revoked ||
        grant.action !== 'project.files.read' ||
        !grant.scope ||
        (await this.deadlineExpired(grant.expiresAt))
      )
        throw new PeerTrustError('peer_resource_denied');
      return { pair, grant };
    };
    const { pair, grant } = await assert();
    const snap = await this.snapshot(
      execution.actor,
      grant,
      pair.localDeviceId,
      pair.peerDeviceId,
      path,
      execution.requestKey,
      async () => {
        await assert();
      }
    );
    return {
      grantId,
      transferId: snap.transferId,
      digest: snap.manifest.digest,
      version: snap.manifest.version
    };
  }
  /** Fixed source references become ordinary target-owned materials before Run admission. */
  async receiveDelegation(
    execution: PeerFileExecution,
    pairingId: string,
    ref: { grantId: string; transferId: string; digest: string; version: number },
    resourceId: string
  ) {
    await this.assertExecution(execution);
    let r = await this.options.transfers.find(
      execution.actor.ownerId,
      pairingId,
      'incoming',
      execution.requestKey
    );
    if (r) {
      if (
        r.sourceId !== ref.transferId ||
        r.grantId !== ref.grantId ||
        r.manifest.digest !== ref.digest ||
        r.manifest.version !== ref.version ||
        r.descriptor.resourceId !== resourceId
      )
        throw new PeerTrustError('peer_transfer_conflict', 409);
    } else {
      const remote = await this.credential(execution, pairingId, ref.grantId);
      const snap = parse(
        PeerFileSnapshotViewSchema,
        await this.options.peer.call(
          remote.pair,
          '/v1/files/status',
          { ...remote.body, transferId: ref.transferId },
          remote.credential.token
        )
      );
      if (
        snap.manifest.sourceDeviceId !== remote.pair.peerDeviceId ||
        snap.manifest.resourceId !== remote.grant.scope!.projectId ||
        snap.manifest.digest !== ref.digest ||
        snap.manifest.version !== ref.version ||
        !inside(remote.grant.scope!.pathPrefix, snap.manifest.path)
      )
        throw new PeerTrustError('peer_transfer_conflict', 409);
      r = await this.options.transfers.prepare({
        ownerId: execution.actor.ownerId,
        pairingId,
        grantId: ref.grantId,
        sourceId: ref.transferId,
        direction: 'incoming',
        requestKey: execution.requestKey,
        manifest: snap.manifest,
        descriptor: {
          ...this.descriptor(execution.actor, snap.manifest, execution.actor.ownerId),
          resourceId
        },
        expiresAt: snap.expiresAt
      });
    }
    await this.start(execution, r);
    const result = await this.options.transfers.status(execution.actor.ownerId, r.id);
    if (result.state !== 'committed')
      throw new PeerTrustError(result.error ?? 'peer_material_pending', 503);
    return this.view(result);
  }
  async close() {
    this.closed = true;
    for (const job of this.jobs.values()) job.abort.abort();
    await Promise.allSettled([...this.jobs.values()].map((j) => j.done));
  }
}

declare module '@keeco/cordis' {
  interface Context {
    peerFiles: { service: PeerFiles; tools: readonly BuiltinToolContribution[] };
  }
}
export function createPeerFilesPlugin(
  options: Omit<PeerFilesOptions, 'peer'> & { authority?: PeerFileAuthority }
): Plugin.Object {
  return {
    name: 'keeco-peer-files',
    inject: ['peerConnections'],
    provide: ['peerFiles'],
    apply(ctx) {
      const service = new PeerFiles({ ...options, peer: ctx.peerConnections.service });
      ctx.provide('peerFiles', {
        service,
        tools: ownBuiltinTools(
          ctx,
          options.authority ? peerFileNativeTools(service, options.authority) : []
        )
      });
      const detach = ctx.peerConnections.service.attachFiles(service);
      const sweep = setInterval(() => {
        void options.transfers.sweep().catch(() => {});
      }, 60000);
      sweep.unref();
      ctx.effect(() => async () => {
        clearInterval(sweep);
        detach();
        await service.close();
      });
    }
  };
}
