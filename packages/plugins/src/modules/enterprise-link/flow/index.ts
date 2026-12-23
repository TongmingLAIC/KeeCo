import {
  accountResourceActionSchema,
  accountResourceRequestSchema,
  type AccountResourceCommand,
  type AccountResourceResult
} from '@keeco/contracts';
import { RouteError, RouteReply, type HostRoute } from '@keeco/contracts/host-route';
import {
  authorizationOrigin,
  verifyConnectionInstance,
  readConnectionResponse,
  type AccountConnections,
  type OutboundCredentialPort
} from '@keeco/identity/portable';

export {
  deviceAuthorizationPreviewSchema,
  deviceAuthorizationIdentitySchema,
  deviceAuthorizationInputSchema,
  parseDeviceAuthorization,
  authorizationOrigin,
  verifyConnectionInstance,
  createDeviceAuthorizationFlow,
  type DeviceAuthorizationFlowDeps,
  type ConnectionListItem,
  type AuthorizationStartOutcome,
  type AuthorizationStateOutcome,
  type RevokeOutcome,
  type DeviceAuthorizationFlow
} from '@keeco/identity/portable';

export async function requestAccountResource(
  deps: {
    links: Pick<AccountConnections, 'list' | 'finish'>;
    credentials: Pick<OutboundCredentialPort, 'outboundCredentialOf'>;
    owner: () => Promise<string | null>;
    fetchImpl?: typeof fetch;
  },
  { connectionId, action, input }: AccountResourceCommand
): Promise<AccountResourceResult> {
  const failure = (status: number, code: string, message: string): AccountResourceResult => ({
    status,
    body: { error: { code, message } }
  });
  const unavailable = () =>
    failure(
      403,
      'device_access_revoked',
      '此设备的远端授权已停止，请在 Web 重新授权。本机使用不受影响。'
    );
  const ownerId = await deps.owner();
  if (!ownerId) return failure(401, 'unauthenticated', '没有有效会话');
  const findConnection = async () =>
    (await deps.links.list(ownerId)).find(
      (item) => item.ownerId === ownerId && item.id === connectionId && item.state === 'connected'
    );
  const connection = await findConnection();
  if (!connection?.deviceId) return unavailable();

  const readOnly = action === 'catalog' || action === 'summary' || action === 'result';
  const fetchImpl = deps.fetchImpl ?? fetch;
  try {
    const origin = authorizationOrigin(connection.baseUrl);
    const credential = await deps.credentials.outboundCredentialOf(connection.targetScope);
    if (
      credential?.kind !== 'ok' ||
      authorizationOrigin(credential.baseUrl) !== origin ||
      (credential.accountLink &&
        (credential.accountLink.linkId !== connection.id ||
          credential.accountLink.accountId !== connection.accountId ||
          credential.accountLink.deviceId !== connection.deviceId))
    )
      return unavailable();

    const stillAuthorized = async () => {
      if ((await deps.owner()) !== ownerId) return false;
      const live = await findConnection();
      if (
        !live ||
        live.deviceId !== connection.deviceId ||
        live.accountId !== connection.accountId ||
        live.targetScope !== connection.targetScope ||
        live.baseUrl !== connection.baseUrl ||
        live.instanceId !== connection.instanceId
      )
        return false;
      const current = await deps.credentials.outboundCredentialOf(live.targetScope);
      return (
        current?.kind === 'ok' &&
        current.generation === credential.generation &&
        current.deviceKey === credential.deviceKey
      );
    };
    await verifyConnectionInstance(connection, fetchImpl);
    if (!(await stillAuthorized())) return unavailable();
    const response = await fetchImpl(`${origin}/api/v1/device-resources/${action}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(action === 'model' ? 120_000 : 30_000),
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${credential.deviceKey}`
      },
      body: JSON.stringify(input)
    });
    if (response.status === 401 || response.status === 404 || response.status >= 500) {
      await response.body?.cancel();
      if (response.status === 401) {
        if (await stillAuthorized()) await deps.links.finish(connection);
        return unavailable();
      }
      if (response.status === 404)
        return failure(
          503,
          'resource_service_unavailable',
          '此服务尚未开放设备资源使用，请联系服务维护者更新。'
        );
      return failure(
        503,
        'resource_execution_unavailable',
        readOnly
          ? '暂时无法读取企业资源，请稍后刷新。'
          : '所选企业资源暂未完成请求，请先核对用量或任务记录。不会自动改用其他模型。'
      );
    }
    const text = await readConnectionResponse(response, 2_000_000, 'resource_response_too_large');
    // A request already in flight cannot return data through a replaced grant or login.
    if (!(await stillAuthorized())) return unavailable();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  } catch {
    return failure(
      503,
      'resource_service_unavailable',
      readOnly
        ? '暂时无法读取远端资源，请稍后重试。'
        : '暂未收到执行结果，请先查看用量或任务记录，避免重复提交。'
    );
  }
}

export interface AccountResourceRouteContext {
  /** Uses the caller's own connection with the credential this host holds for it. */
  request(command: AccountResourceCommand): Promise<AccountResourceResult>;
}

export const accountResourceRoute = {
  method: 'POST',
  path: '/api/v1/account/resources/:action',
  operation: 'account.resources' as const,
  sameOrigin: true,
  async handler(ctx, { params, body }) {
    const action = accountResourceActionSchema.safeParse((params as { action?: unknown }).action);
    if (!action.success) throw new RouteError(404, 'not_found', '资源操作不存在。');
    const parsed = accountResourceRequestSchema.safeParse(body);
    if (!parsed.success)
      throw new RouteError(400, 'invalid_resource_request', '资源请求格式无效。');
    const result = await ctx.request({ action: action.data, ...parsed.data });
    return new RouteReply(result.status, result.body);
  }
} satisfies HostRoute<AccountResourceRouteContext>;
