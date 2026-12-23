import type { FastifyInstance, FastifyRequest } from 'fastify';
import { defineTable, type StorageEngine } from '@keeco/storage';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import {
  documentCollaborationStateSchema,
  sessionDocumentAnnotationSchema,
  sessionDocumentSelectionSchema,
  type Principal,
  type DocumentCollaborationState
} from '@keeco/contracts';
import { DocumentError, type DocumentActor, type DocumentStore } from '@keeco/document';
import {
  ComparisonConflict,
  OfficeComparisonWatches
} from '@keeco/plugins/composition/libraries/documents/host/comparisons';
import { requestOwner } from './host.js';

const paramsSchema = z.strictObject({ documentId: z.string().min(1).max(128) });
const writeSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative(),
  state: documentCollaborationStateSchema
});
const empty: DocumentCollaborationState = { annotations: [], submitted: [] };

export class DocumentCollaborationConflict extends Error {}

/** Review notes of every host; the host supplies the engine. */
export class DocumentCollaboration {
  readonly comparisons: OfficeComparisonWatches;

  constructor(
    private readonly engine: StorageEngine,
    private readonly documents: Pick<DocumentStore, 'readDocument' | 'readCurrentMetadataMany'>
  ) {
    this.comparisons = new OfficeComparisonWatches(engine, documents);
  }

  private async readState(actor: DocumentActor, documentId: string) {
    const row = (
      await this.engine.query(
        'SELECT revision, state FROM document_collaboration_states WHERE tenant_id=? AND owner_user_id=? AND document_id=?',
        [actor.tenantId, actor.userId, documentId]
      )
    ).rows[0];
    return row
      ? { revision: Number(row['revision']), state: JSON.parse(String(row['state'])) as unknown }
      : undefined;
  }

  /** The owner's row changes only from the revision the caller read. */
  private async saveState(
    actor: DocumentActor,
    documentId: string,
    expectedRevision: number,
    state: DocumentCollaborationState
  ) {
    const now = new Date().toISOString();
    const result = await this.engine.query(
      expectedRevision === 0
        ? `INSERT INTO document_collaboration_states (tenant_id, owner_user_id, document_id, revision, state, updated_at)
           VALUES (?,?,?,1,?,?) ON CONFLICT DO NOTHING RETURNING revision`
        : `UPDATE document_collaboration_states SET revision=revision+1, state=?, updated_at=?
           WHERE tenant_id=? AND owner_user_id=? AND document_id=? AND revision=? RETURNING revision`,
      expectedRevision === 0
        ? [actor.tenantId, actor.userId, documentId, JSON.stringify(state), now]
        : [JSON.stringify(state), now, actor.tenantId, actor.userId, documentId, expectedRevision]
    );
    return result.rows[0] ? Number(result.rows[0]['revision']) : undefined;
  }

  async read(actor: DocumentActor, documentId: string) {
    await this.documents.readDocument(actor, documentId, 0);
    const row = await this.readState(actor, documentId);
    return row
      ? { revision: Number(row.revision), state: documentCollaborationStateSchema.parse(row.state) }
      : { revision: 0, state: empty };
  }

  async prepareAnnotation(actor: DocumentActor, documentId: string, raw: unknown) {
    const input = z
      .strictObject({
        selection: sessionDocumentSelectionSchema,
        selections: z.array(sessionDocumentSelectionSchema).min(2).max(16).optional(),
        text: z.string().trim().min(1).max(1000)
      })
      .parse(raw);
    const document = await this.documents.readDocument(actor, documentId, 0);
    if (input.selection.documentId !== documentId)
      throw new z.ZodError([
        { code: 'custom', path: ['selection'], message: '批注必须属于当前文档' }
      ]);
    if (
      input.selection.version !== document.version ||
      input.selection.digest !== document.digest ||
      input.selection.format !== document.format
    )
      throw new DocumentCollaborationConflict('文档已更新，请重新选择批注范围。');
    const now = new Date().toISOString();
    return sessionDocumentAnnotationSchema.parse({
      ...input,
      id: newEntityId(),
      status: 'open',
      createdAt: now,
      updatedAt: now
    });
  }

  async write(actor: DocumentActor, documentId: string, raw: unknown) {
    const { expectedRevision, state } = writeSchema.parse(raw);
    await this.documents.readDocument(actor, documentId, 0);
    const annotationIds = new Set(state.annotations.map((annotation) => annotation.id));
    if (
      annotationIds.size !== state.annotations.length ||
      new Set(state.submitted.map((snapshot) => snapshot.id)).size !== state.submitted.length ||
      [...state.annotations, ...state.submitted].some(
        (entry) => entry.selection.documentId !== documentId
      )
    )
      throw new z.ZodError([
        { code: 'custom', path: ['state'], message: '批注必须属于当前文档且不能重复' }
      ]);
    const revision = await this.saveState(actor, documentId, expectedRevision, state);
    if (revision === undefined) throw new DocumentCollaborationConflict();
    return { revision };
  }
}

export const documentCollaborationStatesTable = defineTable({
  name: 'document_collaboration_states',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    document_id: { type: 'text' },
    revision: { type: 'integer' },
    state: { type: 'json' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'document_id']]
});

export function registerDocumentCollaborationRoutes(
  app: FastifyInstance,
  options: {
    store: Pick<
      DocumentCollaboration,
      'read' | 'write' | 'prepareAnnotation' | 'comparisons'
    > | null;
    resolveActor: (request: FastifyRequest) => DocumentActor;
    admitComparison?: <T>(
      request: FastifyRequest,
      actor: DocumentActor,
      action: () => Promise<T>
    ) => Promise<T>;
    admit?: <T>(
      actor: DocumentActor,
      documentId: string,
      operation: 'read' | 'edit',
      action: () => Promise<T>
    ) => Promise<T>;
  }
) {
  app.register(async (routes) => {
    routes.addHook('onRequest', async (request, reply) => {
      const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
      if (!request.sessionPrincipal && !(request.localActor && principal?.kind === 'local-owner'))
        return reply.code(401).send({
          error: { code: 'authentication_required', message: '需要登录。', requestId: request.id }
        });
    });
    routes.setErrorHandler((error: unknown, request, reply) => {
      const status =
        error instanceof DocumentCollaborationConflict || error instanceof ComparisonConflict
          ? 409
          : error instanceof z.ZodError
            ? 400
            : error instanceof DocumentError && error.code === 'document_not_found'
              ? 404
              : error &&
                  typeof error === 'object' &&
                  'statusCode' in error &&
                  error.statusCode === 403
                ? 403
                : 503;
      if (status === 503) request.log.error({ err: error }, 'document collaboration unavailable');
      return reply.code(status).send({
        error: {
          code: 'document_collaboration_failed',
          message:
            status === 409
              ? (error as Error).message || '批注已在其他窗口更新，请重新加载后重试。'
              : status === 404
                ? '文档不存在或不可访问。'
                : status === 403
                  ? '文档访问未获授权。'
                  : status === 400
                    ? '文档协作参数无效。'
                    : '文档修改记录暂时无法保存，请重试。'
        }
      });
    });
    const context = (request: FastifyRequest) => {
      if (!options.store) throw new Error('document collaboration unavailable');
      return { store: options.store, actor: options.resolveActor(request) };
    };
    const comparisonContext = (request: FastifyRequest) => {
      const { store, actor } = context(request);
      const watchOwner = requestOwner(request);
      const session = request.sessionPrincipal;
      const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
      if (
        !watchOwner?.id ||
        (watchOwner.kind === 'account'
          ? session?.accountId !== watchOwner.id ||
            session.accountAuthentication?.accountId !== watchOwner.id
          : principal?.kind !== 'local-owner' ||
            principal.ownerId !== watchOwner.id ||
            principal.scope.userId !== actor.userId ||
            principal.scope.tenantId !== actor.tenantId)
      )
        throw Object.assign(new Error('comparison_owner_unavailable'), { statusCode: 403 });
      const admitComparison = <T>(action: () => Promise<T>) => {
        if (!options.admitComparison) throw new Error('document_comparison_policy_unavailable');
        return options.admitComparison(request, actor, action);
      };
      return { store, actor: { ...actor, watchOwner }, admitComparison };
    };
    const comparisons = '/api/v1/documents/comparisons';
    const item = z.strictObject({ id: z.uuidv7() });
    routes.get(comparisons, async (request, reply) => {
      const { store, actor, admitComparison } = comparisonContext(request);
      reply.header('cache-control', 'no-store');
      return store.comparisons.list(actor, admitComparison);
    });
    routes.post(comparisons, async (request) => {
      const { store, actor, admitComparison } = comparisonContext(request);
      return store.comparisons.save(actor, request.body, admitComparison);
    });
    routes.patch(comparisons + '/:id', async (request) => {
      const { store, actor, admitComparison } = comparisonContext(request);
      return store.comparisons.save(
        actor,
        request.body,
        admitComparison,
        item.parse(request.params).id
      );
    });
    routes.delete(comparisons + '/:id', async (request) => {
      const { store, actor } = comparisonContext(request);
      return store.comparisons.stop(actor, item.parse(request.params).id, request.body);
    });
    const scope = (request: FastifyRequest) => {
      return {
        ...context(request),
        documentId: paramsSchema.parse(request.params).documentId
      };
    };
    routes.get('/api/v1/documents/:documentId/collaboration', async (request) => {
      const { store, actor, documentId } = scope(request);
      const read = () => store.read(actor, documentId);
      return options.admit ? options.admit(actor, documentId, 'read', read) : read();
    });
    routes.post(
      '/api/v1/documents/:documentId/collaboration/annotation-drafts',
      async (request) => {
        const { store, actor, documentId } = scope(request);
        const prepare = () => store.prepareAnnotation(actor, documentId, request.body);
        return options.admit ? options.admit(actor, documentId, 'edit', prepare) : prepare();
      }
    );
    routes.patch('/api/v1/documents/:documentId/collaboration', async (request) => {
      const { store, actor, documentId } = scope(request);
      const write = () => store.write(actor, documentId, request.body);
      return options.admit ? options.admit(actor, documentId, 'edit', write) : write();
    });
  });
}
