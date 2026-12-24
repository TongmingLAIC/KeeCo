import { createHash } from 'node:crypto';
import type { CollaborationReadActor } from './observations.js';

export interface ResourceSource {
  kind: 'document' | 'attachment';
  id: string;
  version: number;
  digest: string;
  name: string;
  mediaType?: string;
  sizeBytes?: number;
}

export interface CollaborationResource {
  id: string;
  collaborationId: string;
  kind: 'artifact' | 'material';
  type:
    | 'document'
    | 'design'
    | 'spreadsheet'
    | 'code'
    | 'dataset'
    | 'presentation'
    | 'report'
    | 'other';
  title: string;
  summary: string;
  status: 'draft' | 'in_progress' | 'reviewing' | 'completed' | 'archived';
  folderPath: string;
  tags: string[];
  matterId?: string;
  derivedFromId?: string;
  source: ResourceSource;
  sourceOwnerId: string;
  runId?: string;
  activityId?: string;
  revision: number;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export type SaveResourceRequest = Pick<
  CollaborationResource,
  | 'collaborationId'
  | 'kind'
  | 'type'
  | 'title'
  | 'summary'
  | 'status'
  | 'folderPath'
  | 'tags'
  | 'matterId'
  | 'derivedFromId'
  | 'source'
> & { requestId: string; expectedRevision: number };

export interface ResourceQuery {
  collaborationId: string;
  kind: '' | CollaborationResource['kind'];
  query: string;
  offset: number;
  limit: number;
}

export class CollaborationResourceError extends Error {
  constructor(
    readonly code:
      | 'resource_invalid'
      | 'resource_conflict'
      | 'resource_not_found'
      | 'collaboration_access_denied'
  ) {
    super(code);
  }
}

export interface ResourceSources {
  /** Returns authority-derived metadata only after checking exact owner/version/digest. */
  verify(actor: CollaborationReadActor, source: ResourceSource): Promise<ResourceSource>;
}

/**
 * US09 structural port: session-side resource relations stay ONE authority
 * (packages/session SessionResources). The collaboration catalog mirrors a
 * fact only after its own verified save/ingest succeeded; the composition
 * root resolves the collaboration→session binding and skips when unbound.
 * Bytes and document versions never move through this port — only the
 * (resource, version, digest, sourceRef) relation facts.
 */
export interface SessionResourceMirror {
  mirrorResource(input: {
    collaborationId: string;
    /** Who created the fact: the saving human, or the run for ingest. */
    actorType: 'human' | 'agent' | 'service';
    actorId: string;
    relation: 'message_reference' | 'working_set' | 'execution_read' | 'artifact_delivery';
    resourceId: string;
    versionRef: string;
    digest: string;
    sourceRef: string;
    reason?: string;
  }): Promise<{ outcome: 'mirrored' | 'duplicate' | 'skipped'; detail?: string }>;
}

export interface ResourceWrite {
  actor: CollaborationReadActor;
  request: SaveResourceRequest;
  id: string;
  digest: string;
  source: ResourceSource;
  sourceOwnerId: string;
  automatic?: { runId: string; activityId: string };
}

export interface ResourceIngestion {
  collaborationId: string;
  runId: string;
  activityId: string;
  kind: CollaborationResource['kind'];
  type: CollaborationResource['type'];
  source: ResourceSource;
}

export interface CollaborationResourceProjection {
  refresh(runId: string): Promise<void>;
  drain(limit: number): Promise<void>;
  reconcileDocuments?(actor: CollaborationReadActor, collaborationId: string): Promise<void>;
  reconcile(
    actor: CollaborationReadActor,
    collaborationId: string,
    runIds: string[]
  ): Promise<void>;
}

export interface CollaborationResourceStore {
  preflight(
    actor: CollaborationReadActor,
    request: SaveResourceRequest,
    id: string,
    digest: string,
    commandKind?: 'manual' | 'automatic'
  ): Promise<{
    previous: CollaborationResource | null;
    replay: CollaborationResource | null;
  }>;
  save(write: ResourceWrite): Promise<CollaborationResource>;
  list(
    actor: CollaborationReadActor,
    query: ResourceQuery
  ): Promise<{ data: CollaborationResource[]; total: number; hasMore: boolean }>;
  history(
    actor: CollaborationReadActor,
    collaborationId: string,
    resourceId: string,
    before: number
  ): Promise<CollaborationResource[]>;
}

const invalid = () => {
  throw new CollaborationResourceError('resource_invalid');
};
export function resourceText(value: unknown, max: number, optional = false): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value, 'utf8') <= max &&
    (optional || value.length > 0) &&
    !value.includes('\0')
  );
}
export const resourceId = (value: unknown): value is string => resourceText(value, 128);
const integer = (value: number, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= 0 && value <= max;
export function resourceIdentity(
  request: Pick<SaveResourceRequest, 'collaborationId' | 'kind' | 'source'>
): string {
  return `resource-${createHash('sha256').update([request.collaborationId, request.kind, request.source.kind, request.source.id].join('\0')).digest('hex')}`;
}
export function sameResourceSource(a: ResourceSource, b: ResourceSource): boolean {
  return (
    a.kind === b.kind &&
    a.id === b.id &&
    a.version === b.version &&
    a.digest === b.digest &&
    a.name === b.name &&
    (a.mediaType ?? '') === (b.mediaType ?? '') &&
    (a.sizeBytes ?? 0) === (b.sizeBytes ?? 0)
  );
}

/** Catalog membership permits metadata edits; it never grants source ownership. */
export class CollaborationResourceService {
  constructor(
    private readonly store: CollaborationResourceStore,
    private readonly sources: ResourceSources,
    private readonly sessionResources?: SessionResourceMirror
  ) {}

  async save(
    actor: CollaborationReadActor,
    input: SaveResourceRequest
  ): Promise<CollaborationResource> {
    return this.write(actor, input);
  }

  /** Internal only: callers must derive the origin from verified execution receipts. */
  async ingest(
    actor: CollaborationReadActor,
    input: ResourceIngestion
  ): Promise<CollaborationResource> {
    if (!resourceId(input.runId) || !resourceId(input.activityId)) invalid();
    return this.write(
      actor,
      {
        collaborationId: input.collaborationId,
        kind: input.kind,
        type: input.type,
        source: input.source,
        requestId: `${resourceIdentity(input)}:${input.source.version}`,
        expectedRevision: 0,
        title: input.source.name,
        summary: '',
        folderPath: '',
        tags: [],
        status: input.kind === 'material' ? 'completed' : 'in_progress'
      },
      { runId: input.runId, activityId: input.activityId }
    );
  }

  private async write(
    actor: CollaborationReadActor,
    input: SaveResourceRequest,
    automatic?: { runId: string; activityId: string }
  ): Promise<CollaborationResource> {
    actor = { ...actor };
    const r = structuredClone(input);
    const source = r.source;
    if (
      !resourceId(actor.tenantId) ||
      !resourceId(actor.userId) ||
      !resourceId(r.collaborationId) ||
      !resourceId(r.requestId) ||
      !integer(r.expectedRevision, Number.MAX_SAFE_INTEGER - 1) ||
      !['artifact', 'material'].includes(r.kind) ||
      ![
        'document',
        'design',
        'spreadsheet',
        'code',
        'dataset',
        'presentation',
        'report',
        'other'
      ].includes(r.type) ||
      !['draft', 'in_progress', 'reviewing', 'completed', 'archived'].includes(r.status) ||
      !resourceText(r.title, 255) ||
      !resourceText(r.summary, 4000, true) ||
      !resourceText(r.folderPath, 255, true) ||
      !Array.isArray(r.tags) ||
      r.tags.length > 16 ||
      r.tags.some((tag) => !resourceText(tag, 40)) ||
      (r.matterId !== undefined && r.matterId !== '' && !resourceId(r.matterId)) ||
      (r.derivedFromId !== undefined && r.derivedFromId !== '' && !resourceId(r.derivedFromId)) ||
      !source ||
      !['document', 'attachment'].includes(source.kind) ||
      !resourceId(source.id) ||
      !integer(source.version) ||
      source.version < 1 ||
      (source.kind === 'attachment' && source.version !== 1) ||
      !/^sha256:[a-f0-9]{64}$/.test(source.digest) ||
      !resourceText(source.name, 255, source.kind === 'attachment') ||
      !resourceText(source.mediaType ?? '', 255, true) ||
      !integer(source.sizeBytes ?? 0)
    )
      invalid();
    // Explicit key order gives semantically equal JSON requests the same receipt.
    const digest = createHash('sha256')
      .update(
        JSON.stringify(
          automatic
            ? [source.kind, source.id, source.version, source.digest]
            : [
                r.collaborationId,
                r.kind,
                r.type,
                r.title,
                r.summary,
                r.status,
                r.folderPath,
                r.tags,
                r.matterId ?? '',
                r.derivedFromId ?? '',
                r.expectedRevision,
                source.kind,
                source.id,
                source.version,
                source.digest,
                source.name,
                source.mediaType ?? '',
                source.sizeBytes ?? 0
              ]
        )
      )
      .digest('hex');
    const id = resourceIdentity(r);
    const { previous, replay } = await this.store.preflight(
      actor,
      r,
      id,
      digest,
      automatic ? 'automatic' : 'manual'
    );
    if (replay) return replay;
    if (automatic && previous && previous.sourceOwnerId !== actor.userId)
      throw new CollaborationResourceError('collaboration_access_denied');
    if (!automatic && (previous?.revision ?? 0) !== r.expectedRevision)
      throw new CollaborationResourceError('resource_conflict');
    const unchanged = previous && sameResourceSource(previous.source, source);
    if (previous && !unchanged && previous.sourceOwnerId !== actor.userId)
      throw new CollaborationResourceError('collaboration_access_denied');
    // No database transaction remains open while a source authority borrows a connection.
    const verified =
      unchanged && !automatic ? previous.source : await this.sources.verify(actor, source);
    const saved = await this.store.save({
      actor,
      request: r,
      id,
      digest,
      source: verified,
      sourceOwnerId: previous?.sourceOwnerId ?? actor.userId,
      ...(automatic ? { automatic } : {})
    });
    if (this.sessionResources) {
      // The catalog row is durable; the session-side relation is a mirrored
      // fact. A mirror hiccup must not fail the verified save — the receipts
      // projection / reconcile drains re-derive the link (same repair
      // authority that already advances document revisions).
      await this.sessionResources
        .mirrorResource({
          collaborationId: r.collaborationId,
          actorType: automatic ? 'service' : 'human',
          actorId: automatic ? `run:${automatic.runId}` : actor.userId,
          // Produced versions (with a run/call or save receipt) are
          // artifact_delivery; member-added materials join the working set.
          relation: r.kind === 'material' && !automatic ? 'working_set' : 'artifact_delivery',
          resourceId: `${source.kind}:${source.id}`,
          versionRef: `v${source.version}`,
          digest: source.digest,
          sourceRef: automatic
            ? `run:${automatic.runId}:activity:${automatic.activityId}`
            : `collaboration:${r.collaborationId}:save:${digest.slice(0, 16)}`,
          ...(automatic ? {} : { reason: 'collaboration resource saved' })
        })
        .catch(() => undefined);
    }
    return saved;
  }

  async list(actor: CollaborationReadActor, query: ResourceQuery) {
    if (
      !resourceId(actor.tenantId) ||
      !resourceId(actor.userId) ||
      !resourceId(query.collaborationId) ||
      !['', 'artifact', 'material'].includes(query.kind) ||
      !resourceText(query.query, 200, true) ||
      !integer(query.offset, 100000) ||
      !integer(query.limit, 100)
    )
      invalid();
    return this.store.list({ ...actor }, { ...query, limit: query.limit || 50 });
  }

  async history(actor: CollaborationReadActor, collaborationId: string, id: string, before = 0) {
    if (
      !resourceId(actor.tenantId) ||
      !resourceId(actor.userId) ||
      !resourceId(collaborationId) ||
      !resourceId(id) ||
      !integer(before)
    )
      invalid();
    return this.store.history(actor, collaborationId, id, before);
  }
}
