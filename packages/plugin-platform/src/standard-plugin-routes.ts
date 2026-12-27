import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import { z } from 'zod';
import type { StandardPluginService } from './standard-service.js';
import {
  StandardPluginError,
  type StandardActor,
  type StandardRevision
} from './standard-types.js';

export interface StandardPluginRouteContext {
  /** The caller the host authenticated; every service call decides for this actor. */
  readonly actor: StandardActor;
  readonly service: Pick<
    StandardPluginService,
    | 'assertAction'
    | 'inspect'
    | 'runtimeCapabilities'
    | 'enable'
    | 'disable'
    | 'revoke'
    | 'upgrade'
    | 'recover'
    | 'setCodeApproval'
  >;
  /** The package catalog as this host presents it to the caller. */
  packages(): Promise<unknown>;
  /** The caller's installations as this host presents them. */
  installations(inventory: string | undefined): Promise<unknown>;
  /** This host's composition inventory; null when it keeps none. */
  readonly cordis: (() => Promise<unknown>) | null;
}

const refusalMessages: Record<string, string> = {
  invalid_request: '请求内容无效，请检查后重试。',
  unauthenticated: '请先登录。',
  not_found: '未找到对应的插件资源，请刷新后重试。',
  cordis_catalog_unavailable: '当前宿主未提供 Cordis 目录。',
  persistent_platform_required: '当前部署未启用持久化插件平台。',
  standard_operation_failed: '插件操作失败，请稍后重试。'
};

/** A plugin refusal; `reason` names the resource failure behind the code. */
export class StandardPluginRefusal extends RouteError {
  constructor(
    status: number,
    code: string,
    readonly reason?: string,
    /** Text the caller may read; absent when the code is the whole answer. */
    readonly detail?: string
  ) {
    super(status, code, detail ?? refusalMessages[code] ?? '插件操作未能完成，请稍后重试。');
  }
}

/** The refusal every host answers for a failed plugin operation. */
export function standardPluginRefusal(error: unknown): StandardPluginRefusal {
  if (error instanceof z.ZodError) return new StandardPluginRefusal(400, 'invalid_request');
  if (!(error instanceof StandardPluginError))
    return new StandardPluginRefusal(500, 'standard_operation_failed');
  const status =
    error.code === 'unauthorized'
      ? 403
      : error.code === 'not_found'
        ? 404
        : error.code === 'owner_unavailable'
          ? 503
          : error.code === 'activation_failed' || error.code === 'release_failed'
            ? 502
            : error.code === 'invalid_package'
              ? 400
              : 409;
  return new StandardPluginRefusal(
    status,
    error.code,
    error.reason,
    error.reason === 'manifest_dependency_unresolved' ? error.message : undefined
  );
}

const lifecycleSchema = z.strictObject({
  expectedControlVersion: z.number().int().positive(),
  targetPackageId: z.string().min(1).optional(),
  reason: z.string().max(500).optional()
});
const revokeSchema = lifecycleSchema.extend({ removeLocalFiles: z.boolean().optional() });
const enableSchema = lifecycleSchema.extend({
  approvedDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional()
});
const idParams = z.object({ id: z.string().min(1) });
const controlActions = ['enable', 'disable', 'upgrade', 'revoke', 'recover'] as const;

type Route = HostRoute<StandardPluginRouteContext>;

export const listPluginPackagesRoute = {
  method: 'GET',
  path: '/api/v1/standard-plugins/packages',
  operation: 'plugin.packages.list' as const,
  handler: (ctx) => ctx.packages()
} satisfies Route;

export const pluginCordisInventoryRoute = {
  method: 'GET',
  path: '/api/v1/standard-plugins/cordis',
  operation: 'plugin.packages.list' as const,
  async handler(ctx) {
    await ctx.service.assertAction(ctx.actor, 'read');
    if (!ctx.cordis) throw new StandardPluginRefusal(503, 'cordis_catalog_unavailable');
    return { items: await ctx.cordis() };
  }
} satisfies Route;

export const pluginRuntimeCapabilitiesRoute = {
  method: 'GET',
  path: '/api/v1/standard-plugins/runtime-capabilities',
  operation: 'plugin.packages.list' as const,
  handler: (ctx) => ctx.service.runtimeCapabilities(ctx.actor)
} satisfies Route;

export const listPluginInstallationsRoute = {
  method: 'GET',
  path: '/api/v1/standard-plugins/installations',
  operation: 'plugin.installations.list' as const,
  handler: (ctx, { query }) =>
    ctx.installations((query as { inventory?: string } | null)?.inventory)
} satisfies Route;

/** Adapter source belongs to the approved execution component, never to the catalog view. */
export function publicPluginRevision(revision: StandardRevision): StandardRevision {
  if (!revision.components.some((component) => component.kind === 'model-service')) return revision;
  return {
    ...revision,
    components: revision.components.map((component) => {
      if (component.kind !== 'model-service') return component;
      const declaration = component.descriptor.declaration;
      if (!declaration || typeof declaration !== 'object' || !('adapterModules' in declaration))
        return component;
      const { adapterModules: _source, ...publicDeclaration } = declaration;
      return {
        ...component,
        descriptor: { ...component.descriptor, declaration: publicDeclaration }
      };
    })
  };
}

export const inspectPluginInstallationRoute = {
  method: 'GET',
  path: '/api/v1/standard-plugins/installations/:id',
  operation: 'plugin.installations.inspect' as const,
  async handler(ctx, { params }) {
    const snapshot = await ctx.service.inspect(ctx.actor, idParams.parse(params).id);
    return { ...snapshot, revision: publicPluginRevision(snapshot.revision) };
  }
} satisfies Route;

export const controlPluginInstallationRoute = {
  method: 'POST',
  path: '/api/v1/standard-plugins/installations/:id/:action',
  operation: 'plugin.installations.control' as const,
  async handler(ctx, { params, body }) {
    const { id } = idParams.parse(params);
    const action = controlActions.find((name) => name === (params as { action?: unknown }).action);
    if (!action) throw new StandardPluginRefusal(404, 'not_found');
    if (action === 'enable') {
      const input = enableSchema.parse(body);
      return ctx.service.enable(ctx.actor, id, input.expectedControlVersion, input.approvedDigest);
    }
    if (action === 'revoke') {
      const input = revokeSchema.parse(body);
      return ctx.service.revoke(
        ctx.actor,
        id,
        input.expectedControlVersion,
        input.reason ?? '',
        input.removeLocalFiles
      );
    }
    const input = lifecycleSchema.parse(body);
    if (action === 'upgrade') {
      if (!input.targetPackageId)
        throw new StandardPluginError('invalid_package', '请指定升级的目标版本。');
      return ctx.service.upgrade(
        ctx.actor,
        id,
        input.expectedControlVersion,
        input.targetPackageId
      );
    }
    return ctx.service[action](ctx.actor, id, input.expectedControlVersion);
  }
} satisfies Route;

export const pluginCodeApprovalRoute = {
  method: 'POST',
  path: '/api/v1/standard-plugins/packages/:id/code-approval',
  operation: 'plugin.packages.code-approval' as const,
  async handler(ctx, { params, body }) {
    const { id } = idParams.parse(params);
    const input = z
      .strictObject({ digest: z.string().regex(/^sha256:[a-f0-9]{64}$/), approved: z.boolean() })
      .parse(body);
    await ctx.service.setCodeApproval(ctx.actor, id, input.digest, input.approved);
    return { approved: input.approved, digest: input.digest };
  }
} satisfies Route;

export const standardPluginControlRoutes = [
  listPluginPackagesRoute,
  pluginCordisInventoryRoute,
  pluginRuntimeCapabilitiesRoute,
  listPluginInstallationsRoute,
  inspectPluginInstallationRoute,
  controlPluginInstallationRoute,
  pluginCodeApprovalRoute
];
