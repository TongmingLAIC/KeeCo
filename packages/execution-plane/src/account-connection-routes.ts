import { RouteError, RouteReply, type HostRoute } from '@keeco/contracts/host-route';
import { z } from 'zod';
import {
  deviceAuthorizationInputSchema,
  type DeviceAuthorizationFlow
} from './device-authorization.js';

export interface AccountConnectionRouteContext {
  /** The local owner the host authenticated; never a caller-supplied id. */
  readonly ownerId: string;
  installed?(): boolean;
  flow(): DeviceAuthorizationFlow;
  /** Serializes every mutating connection action of this host. */
  coordinate<T>(work: () => Promise<T>): Promise<T>;
  /** A failure the host answers itself rather than as an incomplete connection. */
  hostFailure?(error: unknown): boolean;
}

export const accountConnectionUnauthenticated = () =>
  new RouteError(401, 'unauthenticated', '没有有效会话');

type Route = HostRoute<AccountConnectionRouteContext>;

const incomplete = (
  ctx: AccountConnectionRouteContext,
  error: unknown,
  code: string,
  invalid: string,
  fallback: string
) => {
  if (ctx.hostFailure?.(error)) return error;
  return new RouteError(
    409,
    code,
    error instanceof z.ZodError ? invalid : error instanceof Error ? error.message : fallback
  );
};

export const listAccountConnectionsRoute = {
  method: 'GET',
  path: '/api/v1/account/connection',
  operation: 'account.connection.list' as const,
  handler: async (ctx) =>
    ctx.installed?.() === false
      ? { mode: 'local', connections: [] }
      : ctx.flow().listConnections(ctx.ownerId)
} satisfies Route;

const authorization =
  (action: 'start' | 'status' | 'cancel'): Route['handler'] =>
  async (ctx, { body }) => {
    try {
      return await ctx.coordinate(async () => {
        if (action === 'start')
          return ctx
            .flow()
            .authorizationStart(
              ctx.ownerId,
              z.strictObject({ origin: z.string().max(2048) }).parse(body)
            );
        if (action === 'cancel') return ctx.flow().authorizationCancel(ctx.ownerId);
        return ctx.flow().authorizationStatus(ctx.ownerId);
      });
    } catch (error) {
      throw incomplete(
        ctx,
        error,
        'device_authorization_not_completed',
        '授权响应无效，请重新发起。',
        '授权未完成。'
      );
    }
  };

const connection =
  (action: 'preview' | 'connect'): Route['handler'] =>
  async (ctx, { body }) => {
    const parsed = deviceAuthorizationInputSchema.safeParse(body);
    if (!parsed.success) throw new RouteError(400, 'invalid_authorization', '授权码格式无效。');
    try {
      return await ctx.coordinate(async () =>
        ctx.flow().connectWithCode(ctx.ownerId, parsed.data, action)
      );
    } catch (error) {
      throw incomplete(
        ctx,
        error,
        'connection_not_completed',
        '授权响应格式无效。',
        '连接未完成。'
      );
    }
  };

export const startAccountAuthorizationRoute = {
  method: 'POST',
  path: '/api/v1/account/connection/authorization/start',
  operation: 'account.connection.authorization.start' as const,
  sameOrigin: true,
  handler: authorization('start')
} satisfies Route;

export const accountAuthorizationStatusRoute = {
  method: 'POST',
  path: '/api/v1/account/connection/authorization/status',
  operation: 'account.connection.authorization.status' as const,
  sameOrigin: true,
  handler: authorization('status')
} satisfies Route;

export const cancelAccountAuthorizationRoute = {
  method: 'POST',
  path: '/api/v1/account/connection/authorization/cancel',
  operation: 'account.connection.authorization.cancel' as const,
  sameOrigin: true,
  handler: authorization('cancel')
} satisfies Route;

export const previewAccountConnectionRoute = {
  method: 'POST',
  path: '/api/v1/account/connection/preview',
  operation: 'account.connection.preview' as const,
  sameOrigin: true,
  handler: connection('preview')
} satisfies Route;

export const connectAccountRoute = {
  method: 'POST',
  path: '/api/v1/account/connection/connect',
  operation: 'account.connection.connect' as const,
  sameOrigin: true,
  handler: connection('connect')
} satisfies Route;

export const revokeAccountConnectionRoute = {
  method: 'POST',
  path: '/api/v1/account/connection/:id/revoke',
  operation: 'account.connection.revoke' as const,
  sameOrigin: true,
  handler: (ctx, { params }) =>
    ctx.coordinate(async () => {
      const outcome = await ctx
        .flow()
        .revokeConnection(ctx.ownerId, String((params as { id?: unknown }).id ?? ''));
      if (outcome.kind === 'missing') throw new RouteError(404, 'not_found', '连接不存在。');
      if (outcome.kind === 'proof_unavailable')
        throw new RouteError(
          409,
          'revocation_proof_unavailable',
          '设备凭据不可用，请在 Web 的登录设备页面撤销此设备。'
        );
      // The cloud has not confirmed the revocation yet.
      if (outcome.kind === 'revocation_pending')
        return new RouteReply(202, { state: 'revocation_pending' });
      return { state: 'revoked' };
    })
} satisfies Route;

export const accountConnectionRoutes = [
  listAccountConnectionsRoute,
  startAccountAuthorizationRoute,
  accountAuthorizationStatusRoute,
  cancelAccountAuthorizationRoute,
  previewAccountConnectionRoute,
  connectAccountRoute,
  revokeAccountConnectionRoute
];
