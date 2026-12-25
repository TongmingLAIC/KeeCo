import { createHash } from 'node:crypto';
import {
  CollaborationResourceError,
  type CollaborationReadActor,
  type CollaborationResource,
  type CollaborationResourceStore,
  type ResourceIngestion,
  type ResourceQuery,
  type ResourceSources,
  type SaveResourceRequest,
  type SessionResourceMirror,
  resourceId,
  resourceIdentity,
  resourceText,
  sameResourceSource
} from './collaboration-legacy-vocabulary.js';

/**
 * US11 slice (d): the collaboration resource catalog service, verbatim frozen
 * copy of `packages/collaboration/src/resources.ts`'s class. The catalog
 * remains a live business surface (map §1: 文档产物归既有资源服务) but the
 * aggregate around it is retired — production composes the service from HERE
 * (`@keeco/execution-plane` owns the PG store, projection and document
 * sources already), while the in-repo `@keeco/collaboration` package keeps
 * its own copy for the transitional store-seed test authority. Do not evolve
 * this copy in place: shared vocabulary lives in
 * `collaboration-legacy-vocabulary.ts` and new product surfaces use
 * packages/session + packages/contracts shapes.
 *
 * The class is renamed `LegacyCollaborationResourceService` so the barrel can
 * carry it beside the frozen STRUCTURAL interface of the same original name
 * (`collaboration-legacy-vocabulary.ts` owns `CollaborationResourceService`
 * as the type consumers — e.g. the routes and the projection — already use).
 */

const invalid = () => {
  throw new CollaborationResourceError('resource_invalid');
};
const integer = (value: number, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= 0 && value <= max;

/** Catalog membership permits metadata edits; it never grants source ownership. */
export class LegacyCollaborationResourceService {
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
      await this.sessionResources.mirrorResource({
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
      });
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
    return this.store.list({ ...actor }, { ...query, limit: query.limit ?? 50 });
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
