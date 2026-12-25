import { PluginUnavailableError } from './plugin-errors.js';
import {
  FileError,
  fileEntrySchema,
  fileOperation,
  fileReadRoutes,
  fileRefusal,
  fileVersionRoute,
  filename,
  type FileRouteContext,
  type FileVersionRouteContext,
  type SqlFileCatalog
} from '@keeco/files';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DesktopFileDelivery, DesktopFileReceipt, DesktopFileRecord } from '@keeco/contracts';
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
    kind: z.enum([...entry.shape.kind.options, 'folder']).default('document')
  })
  .strict();
const nativeOperation = z.union([
  nativeEntry.extend({ reveal: z.boolean() }),
  nativeEntry.extend({ action: z.enum(['export', 'share']) })
]);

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
      entry: z.infer<typeof nativeEntry>,
      action: DesktopFileDelivery['action']
    ) => Promise<DesktopFileReceipt & { callId?: string }>;
    nativeDelivery?: {
      available(): Promise<{ platform: string; actions: DesktopFileDelivery['action'][] }>;
      history(
        request: FastifyRequest,
        actor: Actor,
        entry: z.infer<typeof nativeEntry>
      ): Promise<{ items: DesktopFileRecord[] }>;
    };
    writeLocalText?: (
      request: FastifyRequest,
      actor: Actor,
      input: Parameters<SqlFileCatalog['writeLocalText']>[1]
    ) => Promise<unknown>;
    localReference?: (
      request: FastifyRequest,
      actor: Actor,
      id: string
    ) => Promise<{ id: string; name: string; mediaType: string; sizeBytes: number }>;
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
      const { status, message } =
        fileRefusal(error) ??
        (code === '23505'
          ? { status: 409, message: '同名目录已存在' }
          : code === '42P01'
            ? { status: 503, message: '文件目录尚未初始化，请完成数据库升级' }
            : { status: 500, message: '文件操作失败' });
      if (status === 500) request.log.error({ err: error }, 'file operation failed');
      return reply.code(status).send({
        error: {
          code: 'file_operation_failed',
          message,
          requestId: request.id
        }
      });
    });
    const fileErrors = {
      invalid: () => new RouteError(400, 'file_operation_failed', '目录或文件参数无效'),
      // The scope's error handler names every file failure.
      failure(error: unknown): never {
        throw error;
      }
    };
    const commands = options.commandsForRequest;
    if (commands) {
      mountHostRoutes(routes, [fileVersionRoute], {
        ...fileErrors,
        context: (request): FileVersionRouteContext => ({
          async version(capability) {
            const actor = await options.resolveActor(request);
            const read = () => commands(request).version(actor);
            return options.withRead ? options.withRead(request, actor, capability, read) : read();
          }
        })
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
        const write = () => commands(request).command(actor, command);
        return options.withManage ? options.withManage(request, actor, write) : write();
      });
      routes.get('/api/v1/files/commands/:commandId', async (request) => {
        const actor = await options.resolveActor(request);
        const commandId = z
          .string()
          .min(1)
          .max(200)
          .parse((request.params as { commandId: string }).commandId);
        const lookup = () => commands(request).lookupReceipt(actor, commandId);
        return options.withManage ? options.withManage(request, actor, lookup) : lookup();
      });
    }
    mountHostRoutes(routes, fileReadRoutes, {
      ...fileErrors,
      context: (request): FileRouteContext => ({
        read: (capability, action) =>
          execute(
            request,
            (catalog, actor) =>
              action({
                list: async (input) => ({
                  ...(await catalog.list(actor, input)),
                  ...(options.nativeOpen ? { nativeOpen: true } : {}),
                  ...(options.nativeDelivery
                    ? { nativeDelivery: await options.nativeDelivery.available() }
                    : {})
                }),
                get: (input) => catalog.get(actor, input)
              }),
            capability
          ) as ReturnType<typeof action>
      })
    });
    const openNative = options.nativeOpen;
    if (openNative) {
      routes.post('/api/v1/files/open-native', async (request) => {
        const actor = await options.resolveActor(request);
        const input = nativeOperation.parse(request.body);
        const action = 'reveal' in input ? (input.reveal ? 'reveal' : 'open') : input.action;
        if (!options.nativeDelivery && 'action' in input)
          throw new FileError(409, '此设备不支持该文件操作。');
        const { status, callId } = await openNative(
          request,
          actor,
          { kind: input.kind, id: input.id },
          action
        );
        return { result: status, ...(callId ? { callId } : {}) };
      });
    }
    const delivery = options.nativeDelivery;
    if (delivery)
      routes.get('/api/v1/files/native-history', async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        return delivery.history(
          request,
          await options.resolveActor(request),
          nativeEntry.parse(request.query)
        );
      });
    const writeLocalText = options.writeLocalText;
    if (writeLocalText) {
      const change = z.strictObject({
        id: z.uuidv7(),
        expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
        text: z.string().max(1048576)
      });
      routes.post(
        '/api/v1/files/local-content',
        { bodyLimit: 6 * 1048576 + 1024 },
        async (request) =>
          writeLocalText(request, await options.resolveActor(request), change.parse(request.body))
      );
    }
    const localReference = options.localReference;
    if (localReference) {
      routes.post('/api/v1/files/local-reference', async (request, reply) => {
        const actor = await options.resolveActor(request);
        const input = z.strictObject({ id: z.uuidv7() }).parse(request.body);
        const { id, name, mediaType, sizeBytes } = await localReference(request, actor, input.id);
        reply.header('Cache-Control', 'no-store');
        return { id, name, mediaType, sizeBytes };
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
