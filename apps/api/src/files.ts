import { PluginUnavailableError } from './plugin-errors.js';
import {
  FileError,
  fileEntrySchema,
  fileOperation,
  fileReadRoutes,
  filename,
  type FileRouteContext,
  type SqlFileCatalog
} from '@keeco/files';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

type Actor = { tenantId: string; userId: string };
const id = z.string().trim().min(1).max(128);
const folder = z.object({ parentId: id.optional(), name: filename });
const placement = z.object({
  kind: z.enum(['attachment', 'document']),
  id,
  parentId: id.nullable(),
  name: filename.optional()
});
const entry = fileEntrySchema;
const nativeEntry = entry
  .extend({
    kind: z.enum([...entry.shape.kind.options, 'folder']).default('document'),
    reveal: z.boolean()
  })
  .strict();

export { FileError } from '@keeco/files';

export type FileReadPolicy = <T>(
  request: FastifyRequest,
  actor: Actor,
  capability: 'files.list' | 'files.read',
  read: () => Promise<T>
) => Promise<T>;

export function registerFileRoutes(
  app: FastifyInstance,
  options: {
    catalog: Pick<SqlFileCatalog, 'list' | 'get' | 'createFolder' | 'place' | 'operate'> | null;
    resolveActor: (request: FastifyRequest) => Actor | Promise<Actor>;
    withRead?: FileReadPolicy;
    nativeOpen?: (
      request: FastifyRequest,
      actor: Actor,
      entry: Omit<z.infer<typeof nativeEntry>, 'reveal'>,
      reveal: boolean
    ) => Promise<'opened' | 'revealed'>;
    localContent?: (
      request: FastifyRequest,
      actor: Actor,
      id: string,
      reply: import('fastify').FastifyReply
    ) => Promise<unknown>;
    withManage?: <T>(request: FastifyRequest, actor: Actor, write: () => Promise<T>) => Promise<T>;
    commandsForRequest?: (
      request: FastifyRequest
    ) => Pick<SqlFileCatalog, 'version' | 'command' | 'lookupReceipt'>;
    forRequest?: (
      request: FastifyRequest
    ) => Pick<SqlFileCatalog, 'list' | 'get' | 'createFolder' | 'place' | 'operate'>;
  }
) {
  const execute = async (
    request: FastifyRequest,
    action: (
      catalog: Pick<SqlFileCatalog, 'list' | 'get' | 'createFolder' | 'place' | 'operate'>,
      actor: Actor
    ) => Promise<unknown>,
    capability?: 'files.list' | 'files.read'
  ) => {
    const actor = await options.resolveActor(request);
    const catalog = options.forRequest?.(request) ?? options.catalog;
    if (!catalog) throw new FileError(503, '文件存储尚未配置');
    const read = () => action(catalog, actor);
    if (!capability && options.withManage) return options.withManage(request, actor, read);
    return capability && options.withRead
      ? options.withRead(request, actor, capability, read)
      : read();
  };
  app.register(async (routes) => {
    routes.setErrorHandler((error: unknown, request, reply) => {
      if (error instanceof PluginUnavailableError)
        return reply.code(error.statusCode).send({
          error: { code: error.code, message: error.pluginPublicMessage, requestId: request.id }
        });
      const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
      const publicError =
        error instanceof Error && 'statusCode' in error && 'applicationPublicMessage' in error
          ? (error as Error & { statusCode: number; applicationPublicMessage: string })
          : undefined;
      const status = publicError
        ? publicError.statusCode
        : error instanceof FileError
          ? error.status
          : error instanceof z.ZodError
            ? 400
            : code === '23505'
              ? 409
              : code === '42P01'
                ? 503
                : 500;
      const message = publicError
        ? publicError.applicationPublicMessage
        : error instanceof FileError
          ? error.message
          : status === 400
            ? '目录或文件参数无效'
            : status === 409
              ? '同名目录已存在'
              : status === 503
                ? '文件目录尚未初始化，请完成数据库升级'
                : '文件操作失败';
      if (status === 500) request.log.error({ err: error }, 'file operation failed');
      return reply.code(status).send({
        error: {
          code: 'file_operation_failed',
          message,
          requestId: request.id
        }
      });
    });
    if (options.commandsForRequest) {
      routes.get('/api/v1/files/version', async (request) => {
        const actor = await options.resolveActor(request);
        const version = async () => ({
          version: await options.commandsForRequest!(request).version(actor)
        });
        return options.withRead
          ? options.withRead(request, actor, 'files.list', version)
          : version();
      });
      routes.post('/api/v1/files/commands', async (request) => {
        const actor = await options.resolveActor(request);
        const command = z
          .strictObject({
            commandId: z.string().min(1).max(200),
            expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
            operation: fileOperation
          })
          .parse(request.body);
        const write = () => options.commandsForRequest!(request).command(actor, command);
        return options.withManage ? options.withManage(request, actor, write) : write();
      });
      routes.get('/api/v1/files/commands/:commandId', async (request) => {
        const actor = await options.resolveActor(request);
        const commandId = z
          .string()
          .min(1)
          .max(200)
          .parse((request.params as { commandId: string }).commandId);
        const lookup = () => options.commandsForRequest!(request).lookupReceipt(actor, commandId);
        return options.withManage ? options.withManage(request, actor, lookup) : lookup();
      });
    }
    mountHostRoutes(routes, fileReadRoutes, {
      context: (request): FileRouteContext => ({
        read: (capability, action) =>
          execute(
            request,
            (catalog, actor) =>
              action({
                list: async (input) => ({
                  ...(await catalog.list(actor, input)),
                  ...(options.nativeOpen ? { nativeOpen: true } : {})
                }),
                get: (input) => catalog.get(actor, input)
              }),
            capability
          ) as ReturnType<typeof action>
      }),
      invalid: () => new RouteError(400, 'file_operation_failed', '目录或文件参数无效'),
      // The scope's error handler names every file failure.
      failure(error) {
        throw error;
      }
    });
    const openNative = options.nativeOpen;
    if (openNative) {
      routes.post('/api/v1/files/open-native', async (request) => {
        const actor = await options.resolveActor(request);
        const { reveal, ...target } = nativeEntry.parse(request.body);
        return { result: await openNative(request, actor, target, reveal) };
      });
    }
    const localContent = options.localContent;
    if (localContent) {
      routes.get('/api/v1/files/local-content', async (request, reply) => {
        const actor = await options.resolveActor(request);
        const input = z.object({ id }).parse(request.query);
        return localContent(request, actor, input.id, reply);
      });
    }
    routes.post('/api/v1/files/folders', (request) =>
      execute(request, (catalog, actor) => catalog.createFolder(actor, folder.parse(request.body)))
    );
    routes.post('/api/v1/files/placement', (request) =>
      execute(request, (catalog, actor) => catalog.place(actor, placement.parse(request.body)))
    );
    routes.post('/api/v1/files/operations', (request) =>
      execute(request, (catalog, actor) =>
        catalog.operate(actor, fileOperation.parse(request.body))
      )
    );
  });
}
