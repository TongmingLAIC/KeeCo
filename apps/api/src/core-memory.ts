import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';
import { memoryHost } from '@keeco/plugins/composition/libraries/memory-host';
import type { MemoryRouteContext } from '@keeco/plugins/composition/libraries/memory-host';
import { type CoreMemory, CoreMemoryError } from '@keeco/memory';
import type { Context } from '@keeco/cordis';
import { type ScopedMemoryActor } from '@keeco/execution-plane';
import {
  memoryScopeRefSchema,
  saveScopedMemorySchema,
  personalMemoryEntryCommandSchema,
  saveProjectMemorySchema,
  MEMORY_DOCUMENT_BODY_LIMIT
} from '@keeco/contracts';

const memoryBodyLimit = 4_100_000;

type MemoryRouteService = Pick<
  CoreMemory<ScopedMemoryActor>,
  | 'scopes'
  | 'listPersonalEntries'
  | 'writePersonalEntry'
  | 'list'
  | 'save'
  | 'forget'
  | 'document'
  | 'saveDocument'
  | 'history'
  | 'historyIndex'
  | 'historyVersion'
>;
/** Mounted while the host composes: later stages read the organization service. */
export async function mountMemoryOrganization(context: Context): Promise<void> {
  await memoryHost?.mountOrganization(context);
}

export function registerCoreMemoryRoutes(
  app: FastifyInstance,
  sourceService: MemoryRouteService | (() => MemoryRouteService),
  context?: Context,
  resolveActor?: (request: FastifyRequest) => ScopedMemoryActor | null
) {
  if (!memoryHost) return;
  const { memoryRoutes, memoryUnavailable, saveMemoryDocumentRoute } = memoryHost;
  const current = () => (typeof sourceService === 'function' ? sourceService() : sourceService);
  const service: MemoryRouteService = {
    scopes: (...args) => current().scopes(...args),
    listPersonalEntries: (...args) => current().listPersonalEntries(...args),
    writePersonalEntry: (...args) => current().writePersonalEntry(...args),
    list: (...args) => current().list(...args),
    save: (...args) => current().save(...args),
    forget: (...args) => current().forget(...args),
    document: (...args) => current().document(...args),
    saveDocument: (...args) => current().saveDocument(...args),
    history: (...args) => current().history(...args),
    historyIndex: (...args) => current().historyIndex(...args),
    historyVersion: (...args) => current().historyVersion(...args)
  };
  const actor =
    resolveActor ??
    ((request: FastifyRequest): ScopedMemoryActor | null => {
      const account =
        request.accountPrincipal?.authentication ?? request.sessionPrincipal?.accountAuthentication;
      if (account) return { account };
      const user = request.sessionPrincipal?.user;
      return user ? { user: { id: user.id, tenantId: user.tenantId } } : null;
    });
  const use =
    (
      work: (
        source: ScopedMemoryActor,
        request: FastifyRequest,
        reply: import('fastify').FastifyReply
      ) => Promise<unknown>
    ) =>
    async (request: FastifyRequest, reply: import('fastify').FastifyReply) => {
      reply.header('cache-control', 'private, no-store');
      const source = actor(request);
      if (!source)
        return reply
          .code(401)
          .send({ error: { code: 'authentication_required', message: '请先登录。' } });
      const memory = context?.get('memory');
      if (context && (!memory || memory.closed))
        return reply
          .code(503)
          .send({ error: { code: 'memory_unavailable', message: '记忆插件已停用或暂不可用。' } });
      try {
        return await work(source, request, reply);
      } catch (error) {
        if (error instanceof Error && error.message === 'core_memory_closed')
          return reply
            .code(503)
            .send({ error: { code: 'memory_unavailable', message: '记忆插件已停用或暂不可用。' } });
        if (error instanceof z.ZodError)
          return reply
            .code(400)
            .send({ error: { code: 'memory_invalid', message: '请检查记忆内容。' } });
        if (!(error instanceof CoreMemoryError)) throw error;
        const status =
          error.code === 'memory_denied' ? 403 : error.code === 'memory_invalid' ? 400 : 409;
        return reply.code(status).send({
          error: {
            code: error.code,
            message:
              status === 403
                ? '当前没有此范围的权限。'
                : error.code === 'memory_duplicate'
                  ? '已有相同的记忆条目。'
                  : '记忆已发生变化，请刷新后重试。'
          }
        });
      }
    };
  app.get(
    '/api/v1/memory/entries',
    use(async (source) => ({ entries: await service.listPersonalEntries(source) }))
  );
  app.post(
    '/api/v1/memory/entries',
    use((source, request) =>
      service.writePersonalEntry(source, personalMemoryEntryCommandSchema.parse(request.body))
    )
  );
  // Compatibility URLs for older clients; writes now replace the one scope document.
  app.get(
    '/api/v1/memory/records',
    use(async (source, request) => {
      const query = memoryScopeRefSchema
        .extend({ query: z.string().max(500).optional() })
        .parse(request.query);
      return { records: await service.list(source, query, query.query) };
    })
  );
  app.post(
    '/api/v1/memory/records',
    { bodyLimit: memoryBodyLimit },
    use((source, request) => {
      const input = saveScopedMemorySchema.parse(request.body);
      if (input.scope.kind === 'project') throw new CoreMemoryError('memory_invalid');
      return service.save(source, input);
    })
  );
  if (context)
    app.post(
      '/api/v1/memory/document/organize',
      use(async (source, request) => {
        const scope = memoryScopeRefSchema.parse(request.body);
        if (
          !(await service.scopes(source)).some(
            (s) => s.kind === scope.kind && s.id === scope.id && s.writable
          )
        )
          throw new CoreMemoryError('memory_denied');
        const base = await service.document(source, scope);
        const result = await context
          .get('memoryOrganization')!
          .propose(base.memory.text, AbortSignal.timeout(5000));
        const current = await service.document(source, scope);
        if (base.revision !== current.revision) throw new CoreMemoryError('memory_conflict');
        return { base, ...result };
      })
    );
  mountHostRoutes(app, memoryRoutes, {
    bodyLimit: (route) =>
      route === saveMemoryDocumentRoute ? MEMORY_DOCUMENT_BODY_LIMIT : undefined,
    context(request): MemoryRouteContext {
      const source = actor(request);
      if (!source) throw new RouteError(401, 'authentication_required', '请先登录。');
      const memory = context?.get('memory');
      if (context && (!memory || memory.closed)) throw memoryUnavailable();
      return {
        memory: {
          scopes: () => service.scopes(source),
          document: (scope) => service.document(source, scope),
          saveDocument: (input) => service.saveDocument(source, input),
          forget: (input) => service.forget(source, input),
          history: (scope) => service.history(source, scope),
          historyIndex: (scope, page) => service.historyIndex(source, scope, page),
          historyVersion: (scope, revision) => service.historyVersion(source, scope, revision)
        },
        selection: () => context?.get('contextPolicy') ?? undefined
      };
    },
    invalid: () => new RouteError(400, 'memory_invalid', '请检查记忆内容。'),
    failure(error) {
      throw error;
    },
    refusal: (error) => ({ error: { code: error.code, message: error.message } })
  });
  const projectScope = (request: FastifyRequest) => ({
    kind: 'project' as const,
    id: z.object({ projectId: z.string().min(1) }).parse(request.params).projectId
  });
  app.get(
    '/api/v1/projects/:projectId/memory',
    use(async (source, request) => {
      const { private: _private, ...document } = await service.document(
        source,
        projectScope(request)
      );
      return document;
    })
  );
  app.post(
    '/api/v1/projects/:projectId/memory',
    { bodyLimit: memoryBodyLimit },
    use(async (source, request) => {
      const input = saveProjectMemorySchema.parse(request.body);
      const receipt = await service.save(source, {
        scope: projectScope(request),
        title: '项目记忆',
        body: input.memory.text,
        enabled: input.enabled,
        private: false,
        expectedRevision: input.expectedRevision,
        commandId: input.commandId
      });
      return { revision: receipt.revision, replayed: receipt.replayed };
    })
  );
}
