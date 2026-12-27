import { HarnessOperationError } from '@keeco/harness';
import {
  PluginPlatformError,
  pluginInstallSchema,
  pluginLifecycleSchema,
  pluginPackageRegisterSchema,
  type PluginPlatformService
} from '@keeco/plugin-platform';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CordisNativeManagement } from './cordis-native-management.js';
import { PluginHttpError, idempotencyKey, readJsonObjectBody } from './plugin-http.js';

/**
 * Plugin platform REST surface. Tenant-admin only. Mutations
 * carry the legacy concurrency contract: installs require the Idempotency-Key
 * header, lifecycle transitions require expectedControlVersion in the body.
 * The service owns all semantics; this file only validates and maps errors.
 */

export interface PluginPlatformActor {
  readonly tenantId: string;
  readonly userId: string;
  readonly admin: boolean;
}

export interface PluginPlatformRouteOptions {
  service: PluginPlatformService;
  nativeManagement?: CordisNativeManagement | null;
  resolveActor: (request: FastifyRequest) => PluginPlatformActor | Promise<PluginPlatformActor>;
  /**
   * B02/B09: explicit content acquisition — installs the package's bytes
   * into the harness PackageStore (safe extraction, digest-addressed
   * immutable directory). Import stays metadata-only by design; enable
   * refuses missing content fail-closed, and THIS endpoint is the step that
   * makes it loadable.
   */
  installContent?: (
    actor: PluginPlatformActor,
    packageId: string,
    files: readonly { path: string; bytes: Uint8Array }[]
  ) => Promise<{ contentDigest: string }>;
}

interface QueryParams {
  current?: string;
  pageSize?: string;
  [key: string]: string | undefined;
}

function envelope<T>(
  rows: T[],
  query: QueryParams
): { data: T[] } | { data: T[]; pagination: unknown } {
  if (query['current'] === undefined && query['pageSize'] === undefined) return { data: rows };
  const current = Math.max(Number(query['current'] ?? 1) || 1, 1);
  const pageSize = Math.min(Math.max(Number(query['pageSize'] ?? 20) || 20, 1), 200);
  const start = (current - 1) * pageSize;
  return {
    data: rows.slice(start, start + pageSize),
    pagination: { current, pageSize, total: rows.length }
  };
}

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

const ERROR_STATUS: Record<string, number> = {
  plugin_not_found: 404,
  plugin_conflict: 409,
  plugin_control_version_conflict: 409,
  plugin_withdrawn: 409,
  plugin_dependency_cycle: 422,
  plugin_dependency_missing: 422,
  plugin_dependency_conflict: 422,
  plugin_peer_conflict: 422,
  plugin_untrusted_activation: 403,
  plugin_activation_failed: 502,
  plugin_release_failed: 500,
  plugin_invalid_state: 400
};

function sendPluginError(error: unknown, request: FastifyRequest, reply: FastifyReply): boolean {
  if (!(error instanceof PluginPlatformError)) return false;
  fail(reply, request, ERROR_STATUS[error.code] ?? 400, error.code, error.message);
  return true;
}

function requireAdmin(
  actor: PluginPlatformActor,
  request: FastifyRequest,
  reply: FastifyReply
): boolean {
  if (actor.admin) return true;
  fail(reply, request, 403, 'plugin_unauthorized', '需要企业管理员权限才能管理插件。');
  return false;
}

export function registerPluginPlatformRoutes(
  app: FastifyInstance,
  options: PluginPlatformRouteOptions
): void {
  const { service, resolveActor } = options;

  const handle = async <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    fn: () => Promise<T>
  ): Promise<FastifyReply | T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof PluginHttpError)
        return fail(reply, request, error.status, error.code, error.message);
      if (error instanceof HarnessOperationError)
        return fail(
          reply,
          request,
          error.fact.code === 'control-version-conflict' ? 409 : 422,
          error.fact.code,
          error.fact.phase
        );
      if (sendPluginError(error, request, reply)) return reply;
      throw error;
    }
  };

  // ---- /api/v1/plugin-packages (import = metadata only) ----

  // ---- /api/v1/plugin-packages/:id/content (B02/B09: explicit acquisition) ----

  app.post(
    '/api/v1/plugin-packages/:id/content',
    { bodyLimit: 64 * 1024 * 1024 },
    async (request, reply) => {
      const who = await resolveActor(request);
      if (!requireAdmin(who, request, reply)) return reply;
      if (!options.installContent)
        return fail(
          reply,
          request,
          503,
          'plugin_content_store_unavailable',
          '当前部署未装配插件内容存储。'
        );
      const id = (request.params as { id?: string }).id ?? '';
      const body = request.body as { files?: { path?: unknown; contentBase64?: unknown }[] } | null;
      if (!Array.isArray(body?.files) || body.files.length === 0)
        return fail(reply, request, 400, 'plugin_invalid_request', '请提供要导入的文件列表。');
      const files: { path: string; bytes: Uint8Array }[] = [];
      for (const file of body.files) {
        if (typeof file?.path !== 'string' || typeof file.contentBase64 !== 'string')
          return fail(
            reply,
            request,
            400,
            'plugin_invalid_request',
            '每个文件都需要路径和 base64 内容。'
          );
        const bytes = Buffer.from(file.contentBase64, 'base64');
        if (bytes.toString('base64') !== file.contentBase64)
          return fail(
            reply,
            request,
            400,
            'plugin_invalid_request',
            '文件内容不是规范的 base64 编码。'
          );
        files.push({ path: file.path, bytes: Uint8Array.from(bytes) });
      }
      return handle(request, reply, async () => {
        const installed = await options.installContent!(who, id, files);
        return { packageId: id, ...installed };
      });
    }
  );

  app.get('/api/v1/plugin-packages', async (request, reply) => {
    const who = await resolveActor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    const rows = await service.listPackages(who.tenantId);
    return envelope(rows, request.query as QueryParams);
  });

  app.post('/api/v1/plugin-packages', async (request, reply) => {
    const who = await resolveActor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    const parsed = pluginPackageRegisterSchema.safeParse(request.body);
    if (!parsed.success) {
      return fail(reply, request, 400, 'plugin_invalid_request', '请求内容无效，请检查后重试。');
    }
    return handle(request, reply, async () => {
      const record = await service.registerPackage({
        tenantId: who.tenantId,
        sourceNamespace: parsed.data.sourceNamespace,
        packageKey: parsed.data.packageKey,
        version: parsed.data.version,
        digest: parsed.data.digest,
        kind: parsed.data.kind,
        ...(parsed.data.manifest !== undefined ? { manifest: parsed.data.manifest } : {}),
        ...(parsed.data.dependencies !== undefined
          ? {
              dependencies: parsed.data.dependencies.map((dependency) => ({
                sourceNamespace: dependency.sourceNamespace,
                packageKey: dependency.packageKey,
                ...(dependency.version !== undefined ? { version: dependency.version } : {}),
                ...(dependency.optional !== undefined ? { optional: dependency.optional } : {})
              }))
            }
          : {})
      });
      return reply.code(201).send({ data: record });
    });
  });

  // ---- /api/v1/plugin-installations ----

  app.get('/api/v1/plugin-installations', async (request, reply) => {
    const who = await resolveActor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    const rows = await service.listInstallations(who.tenantId);
    return envelope(rows, request.query as QueryParams);
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/plugin-installations/:id/owners',
    async (request, reply) => {
      const who = await resolveActor(request);
      if (!requireAdmin(who, request, reply)) return reply;
      return handle(request, reply, async () => ({
        data: await service.ownerStatus(who.tenantId, request.params.id)
      }));
    }
  );

  app.post('/api/v1/plugin-installations', async (request, reply) => {
    const who = await resolveActor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    const idempotencyKey = request.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
      return fail(reply, request, 400, 'plugin_invalid_request', '请求缺少 Idempotency-Key。');
    }
    const parsed = pluginInstallSchema.safeParse(request.body);
    if (!parsed.success) {
      return fail(reply, request, 400, 'plugin_invalid_request', '请求内容无效，请检查后重试。');
    }
    return handle(request, reply, async () => {
      const result = await service.install({
        tenantId: who.tenantId,
        packageId: parsed.data.packageId,
        scopeKind: parsed.data.scopeKind,
        scopeId: parsed.data.scopeId ?? null,
        idempotencyKey
      });
      return reply.code(result.replayed ? 200 : 201).send({ data: result.installation });
    });
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/plugin-installations/:id/versions',
    async (request, reply) => {
      const who = await resolveActor(request);
      if (!requireAdmin(who, request, reply)) return reply;
      return handle(request, reply, async () => {
        if (!options.nativeManagement)
          throw new PluginPlatformError('plugin_invalid_state', '当前部署未启用原生插件管理。');
        return options.nativeManagement.versions(who, request.params.id);
      });
    }
  );
  app.post<{ Params: { id: string } }>(
    '/api/v1/plugin-installations/:id/version',
    async (request, reply) => {
      const who = await resolveActor(request);
      if (!requireAdmin(who, request, reply)) return reply;
      return handle(request, reply, async () => {
        if (!options.nativeManagement)
          throw new PluginPlatformError('plugin_invalid_state', '当前部署未启用原生插件管理。');
        return options.nativeManagement.changeVersion(
          who,
          request.params.id,
          readJsonObjectBody(request),
          idempotencyKey(request)
        );
      });
    }
  );

  for (const action of ['enable', 'disable', 'uninstall'] as const) {
    app.post(`/api/v1/plugin-installations/${action}`, async (request, reply) => {
      const who = await resolveActor(request);
      if (!requireAdmin(who, request, reply)) return reply;
      const parsed = pluginLifecycleSchema.safeParse(request.body);
      if (!parsed.success) {
        return fail(
          reply,
          request,
          400,
          'plugin_invalid_request',
          '请求内容无效：需要提供插件标识和当前控制版本号。'
        );
      }
      return handle(request, reply, async () => {
        const { id, expectedControlVersion, reason } = parsed.data;
        if (options.nativeManagement) {
          const store = options.nativeManagement.options.lifecycle.store;
          const installation = await store.findInstallation(who.tenantId, id);
          const pkg = installation
            ? await store.findPackage(who.tenantId, installation.packageId)
            : null;
          if (Array.isArray(pkg?.manifest['entries'])) {
            const key = request.headers['idempotency-key'];
            if (typeof key !== 'string' || !key.trim() || key.length > 256)
              return fail(
                reply,
                request,
                400,
                'plugin_invalid_request',
                '插件生命周期操作需要提供 Idempotency-Key。'
              );
            if (action === 'uninstall')
              return {
                data: await options.nativeManagement.uninstall(who, id, expectedControlVersion)
              };
            const view = await options.nativeManagement.change(
              who,
              id,
              action,
              expectedControlVersion,
              key
            );
            return {
              data: await store.findInstallation(who.tenantId, id),
              applyOutcome: view.applyOutcome
            };
          }
        }
        if (action !== 'uninstall')
          throw new PluginPlatformError(
            'plugin_invalid_state',
            '可执行插件生命周期操作需要通过 Harness 运行时端点完成。'
          );
        const existing = (await service.listInstallations(who.tenantId)).find(
          (row) => row.id === id
        );
        if (existing?.desiredState === 'enabled' || existing?.observedState === 'active')
          throw new PluginPlatformError(
            'plugin_invalid_state',
            '卸载前请先通过 Harness 停用此安装。'
          );
        const record = await service.uninstall(
          who.tenantId,
          id,
          expectedControlVersion,
          reason ?? 'operator request'
        );
        return { data: record };
      });
    });
  }
}
