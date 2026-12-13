/**
 * Node-free core of the local account-connection owner (phase 5d, 2026-10-23).
 *
 * Everything the device-authorization flow actually DECIDES lives here so the
 * desktop Fastify registrar (apps/api local-account-connection.ts) and the
 * mobile trusted host compose the SAME owner: origin admission,
 * authorization-code parsing, the preview/connect handshake (durable
 * cancellation proof before consume), the pending-authorization state machine
 * and the revoke ladder. The module is deliberately free of Node builtins —
 * `Buffer` base64url decoding is @keeco/contracts/base64 (Node-lenient,
 * URL-safe alphabet accepted), the remote deadline is the platform
 * `AbortSignal.timeout` (the mobile realm installs a native-timer twin over
 * its standard surface), and the device key is minted by an injected
 * `newDeviceKey` (the desktop newSessionToken / the mobile CSPRNG facility —
 * same 32-byte base64url shape). Callers keep their own serialization: the
 * Fastify layer wraps calls in `coordinate`, the trusted engine queue
 * serializes entries.
 */
import { z } from 'zod';
import { isEntityId, isAccountReferenceIncludingLegacy } from '@keeco/ids';
import { decodeBase64Text } from '@keeco/contracts/base64';
import { pairingConsumedSchema } from '@keeco/contracts/connection-transport';
import {
  accountResourceActionSchema,
  accountResourceRequestSchema,
  type AccountResourceCommand,
  type AccountResourceResult
} from '@keeco/contracts';
import { RouteError, RouteReply, type HostRoute } from '@keeco/contracts/host-route';
import type {
  AccountConnection,
  OutboundCredentialPort,
  AccountConnections
} from '@keeco/identity/portable';

const entity = z.string().refine(isEntityId);
// Existing references arrive from the authenticated remote authority. Do not
// rewrite historical account/tenant keys merely to connect a new UUID v7 device.
const accountReference = z.string().refine(isAccountReferenceIncludingLegacy);
const tenantReference = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);
export const deviceAuthorizationPreviewSchema = z.object({
  instanceId: entity.optional(),
  accountId: accountReference,
  displayName: z.string(),
  enterprises: z.array(z.object({ id: tenantReference, name: z.string() })).optional(),
  tenantId: tenantReference,
  expiresAt: z.string().datetime()
});
export const deviceAuthorizationIdentitySchema = z.object({
  instanceId: entity.optional(),
  accountId: accountReference,
  deviceId: entity,
  enterprises: z.array(z.object({ id: tenantReference, name: z.string() }))
});
export const deviceAuthorizationInputSchema = z
  .object({
    authorizationCode: z.string().min(1).max(4096),
    confirmAccountId: accountReference.optional()
  })
  .strict();
const authorizationStartResultSchema = z.object({
  userCode: z.string().regex(/^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/),
  secret: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  expiresAt: z.string().datetime()
});
const authorizationStateSchema = z.object({
  state: z.enum(['pending', 'approved', 'expired', 'canceled'])
});

export function parseDeviceAuthorization(value: string) {
  if (!value.startsWith('keeco-connect:')) throw new Error('请粘贴 Web 页面生成的完整授权码。');
  if (value.startsWith('keeco-connect:https://')) {
    const url = new URL(value.slice('keeco-connect:'.length));
    if (
      url.username ||
      url.password ||
      url.search ||
      url.pathname !== '/' ||
      !/^[A-Za-z0-9_-]{1,512}$/.test(url.hash.slice(1))
    )
      throw new Error('授权码格式无效。');
    return {
      version: 1 as const,
      origin: authorizationOrigin(url.origin),
      code: url.hash.slice(1)
    };
  }
  const parsed = z
    .object({
      version: z.literal(1),
      origin: z.string().max(2048),
      code: z.string().min(1).max(512)
    })
    .strict()
    .parse(
      JSON.parse(new TextDecoder().decode(decodeBase64Text(value.slice('keeco-connect:'.length))))
    );
  return { ...parsed, origin: authorizationOrigin(parsed.origin) };
}

export function authorizationOrigin(value: string) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))
  )
    throw new Error('授权地址必须是安全的 HTTPS 服务。');
  return url.origin;
}

async function readRemoteText(response: Response, limit: number, overflow: string) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  let text = '',
    bytes = 0;
  const decoder = new TextDecoder();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new Error(overflow);
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    await reader.cancel();
  }
  return text;
}

/** Public issuer metadata is checked before an existing secret leaves its bound connection. */
export async function verifyConnectionInstance(
  connection: { baseUrl: string; instanceId?: string },
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (!connection.instanceId) return;
  const origin = authorizationOrigin(connection.baseUrl);
  const response = await fetchImpl(`${origin}/api/v1/connection-instance`, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok || !response.body) throw new Error('connection_instance_unavailable');
  const text = await readRemoteText(response, 4096, 'connection_instance_invalid');
  const identity = z
    .strictObject({ protocolVersion: z.literal(1), instanceId: entity })
    .parse(JSON.parse(text));
  if (identity.instanceId !== connection.instanceId) throw new Error('connection_instance_changed');
}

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
    const text = await readRemoteText(response, 2_000_000, 'resource_response_too_large');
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

export interface DeviceAuthorizationFlowDeps {
  signal?: AbortSignal;
  links: AccountConnections;
  credentials: OutboundCredentialPort;
  fetchImpl?: typeof fetch;
  /** 32 random bytes as unpadded base64url — the presented device-key proof. */
  newDeviceKey(): string;
  /** Honest device identity for the remote's device records/UI. */
  deviceName: string;
  userAgent: string;
}

export type ConnectionListItem = {
  id: string;
  accountId: string;
  deviceId: string | null;
  baseUrl: string;
  instanceId?: string;
  state: AccountConnection['state'];
  availability: 'available' | 'unavailable' | 'stopped';
  enterprises?: { id: string; name: string }[];
};

export type AuthorizationStartOutcome = {
  state: 'pending';
  userCode: string;
  expiresAt: string;
  verificationUrl: string;
};

/** Status/cancel answers mirror the remote's bare state — no extra fields. */
export type AuthorizationStateOutcome =
  { state: 'idle' } | { state: 'connected' } | { state: 'pending' | 'expired' | 'canceled' };

export type RevokeOutcome =
  | { kind: 'missing' }
  | { kind: 'revoked' }
  | { kind: 'proof_unavailable' }
  | { kind: 'revocation_pending' };

interface PendingAuthorization {
  origin: string;
  secret: string;
  userCode: string;
  expiresAt: string;
  verificationUrl: string;
  connected?: boolean;
}

export function createDeviceAuthorizationFlow(deps: DeviceAuthorizationFlowDeps) {
  const remote = async (
    origin: string,
    path: string,
    body?: unknown,
    key?: string,
    instanceId?: string
  ) => {
    if (deps.signal?.aborted) throw new Error('连接插件已停用。');
    if (instanceId)
      await verifyConnectionInstance({ baseUrl: origin, instanceId }, deps.fetchImpl ?? fetch);
    return (deps.fetchImpl ?? fetch)(`${origin}${path}`, {
      method: 'POST',
      redirect: 'error',
      signal: deps.signal
        ? AbortSignal.any([deps.signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000),
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {})
      },
      body: JSON.stringify(body ?? {})
    });
  };
  const revoke = async (connection: AccountConnection, proof: { key: string; code?: string }) => {
    const response = await remote(
      connection.baseUrl,
      '/api/v1/device-access/revoke',
      proof.code ? { code: proof.code } : undefined,
      proof.key,
      connection.instanceId
    );
    if (!response.ok && response.status !== 401) throw new Error('云端暂未确认撤销。');
    await deps.links.finish(connection);
  };
  const preview = async (code: ReturnType<typeof parseDeviceAuthorization>) => {
    const response = await remote(code.origin, '/api/v1/device-access/preview', {
      code: code.code
    });
    if (!response.ok) throw new Error('授权码已失效，或该 Web 服务尚未支持设备接入。');
    const facts = deviceAuthorizationPreviewSchema.parse(await response.json());
    if (Date.parse(facts.expiresAt) <= Date.now()) throw new Error('授权码已过期。');
    return facts;
  };
  const completeConnection = async (
    ownerId: string,
    code: ReturnType<typeof parseDeviceAuthorization>,
    action: 'preview' | 'connect',
    confirmAccountId?: string
  ) => {
    const facts = await preview(code);
    const links = await deps.links.list(ownerId);
    if (
      links.some(
        (link) =>
          link.state !== 'revoked' &&
          (link.baseUrl === code.origin ||
            (facts.instanceId && link.instanceId === facts.instanceId))
      )
    )
      throw new Error('请先断开此服务的现有连接。');
    if (action === 'preview') return { ...facts, baseUrl: code.origin };
    if (confirmAccountId !== facts.accountId && confirmAccountId !== 'web-approved')
      throw new Error('请确认经 Web 核验的账号后再连接。');
    await deps.links.ready();
    const targetScope = facts.instanceId
      ? `cloud:${facts.instanceId}:${facts.tenantId}`
      : `cloud:${facts.tenantId}`;
    if (await deps.credentials.outboundCredentialOf(targetScope))
      throw new Error('此目标已有设备凭据，请先处理原连接。');
    const key = deps.newDeviceKey();
    const proof = { key, code: code.code };
    let connection = await deps.links.begin({
      ownerId,
      ...(facts.instanceId ? { instanceId: facts.instanceId } : {}),
      accountId: facts.accountId,
      deviceId: null,
      targetScope,
      baseUrl: code.origin
    });
    // The cancellation proof is durable BEFORE consume. A lost response cannot orphan access.
    await deps.links.suspend(connection, JSON.stringify(proof));
    try {
      const response = await remote(code.origin, '/api/v1/connectors/devices/pairing/consume', {
        code: code.code,
        deviceKey: key,
        metadata: { ip: null, userAgent: deps.userAgent }
      });
      if (!response.ok) throw new Error('Web 授权未完成。');
      const consumed = pairingConsumedSchema.parse(await response.json());
      if (consumed.accountId !== facts.accountId || consumed.tenantId !== facts.tenantId)
        throw new Error('授权账号发生变化。');
      if (facts.instanceId) {
        const verified = await remote(
          code.origin,
          '/api/v1/device-access/identity',
          undefined,
          key,
          facts.instanceId
        );
        if (!verified.ok) throw new Error('实例身份验证失败。');
        const identity = deviceAuthorizationIdentitySchema.parse(await verified.json());
        if (
          identity.instanceId !== facts.instanceId ||
          identity.accountId !== facts.accountId ||
          identity.deviceId !== consumed.deviceId
        )
          throw new Error('实例身份发生变化。');
      }
      connection = await deps.links.recordDevice(connection, consumed.deviceId);
      await deps.credentials.recordOutboundCredential({
        accountLink: {
          linkId: connection.id,
          accountId: facts.accountId,
          deviceId: consumed.deviceId
        },
        targetScope,
        deviceKey: key,
        generation: consumed.generation,
        expiresAt: consumed.expiresAt,
        baseUrl: code.origin,
        targetTenantId: consumed.tenantId
      });
      await deps.links.activate(connection);
    } catch {
      try {
        await revoke(connection, proof);
      } catch {
        /* Sealed cancellation remains available after restart. */
      }
      throw new Error('本机未能完成连接，授权已停止；请查看连接状态并重试撤销。');
    }
    return { connected: true, accountId: facts.accountId };
  };
  // Pending handoffs contain only a short-lived secret. A host restart abandons
  // them safely; no device is created until the existing durable consume flow.
  const pending = new Map<string, PendingAuthorization>();
  return {
    async listConnections(
      ownerId: string
    ): Promise<{ mode: 'local'; connections: ConnectionListItem[] }> {
      const listed = await Promise.all(
        (await deps.links.list(ownerId)).map(
          async (connection): Promise<ConnectionListItem | null> => {
            // Finished revocations stay stored so a retry remains idempotent.
            // They are not live connections and must not re-enter the list.
            if (connection.state === 'revoked') return null;
            const view = {
              id: connection.id,
              accountId: connection.accountId,
              deviceId: connection.deviceId,
              baseUrl: connection.baseUrl,
              ...(connection.instanceId ? { instanceId: connection.instanceId } : {}),
              state: connection.state
            };
            if (connection.state !== 'connected') return { ...view, availability: 'stopped' };
            try {
              const credential = await deps.credentials.outboundCredentialOf(
                connection.targetScope
              );
              if (credential?.kind !== 'ok') return { ...view, availability: 'unavailable' };
              const response = await remote(
                connection.baseUrl,
                '/api/v1/device-access/identity',
                undefined,
                credential.deviceKey,
                connection.instanceId
              );
              if (response.status === 401) {
                await deps.links.finish(connection);
                return null;
              }
              if (!response.ok) return { ...view, availability: 'unavailable' };
              const identity = deviceAuthorizationIdentitySchema.parse(await response.json());
              if (
                (connection.instanceId !== undefined &&
                  identity.instanceId !== connection.instanceId) ||
                identity.accountId !== connection.accountId ||
                identity.deviceId !== connection.deviceId
              )
                return { ...view, availability: 'unavailable' };
              return { ...view, availability: 'available', enterprises: identity.enterprises };
            } catch {
              return { ...view, availability: 'unavailable' };
            }
          }
        )
      );
      return {
        mode: 'local',
        connections: listed.filter(
          (connection): connection is ConnectionListItem => connection !== null
        )
      };
    },
    async authorizationStart(
      ownerId: string,
      input: { origin: string }
    ): Promise<AuthorizationStartOutcome> {
      let current = pending.get(ownerId);
      const origin = authorizationOrigin(input.origin);
      if (
        (await deps.links.list(ownerId)).some(
          (link) => link.baseUrl === origin && link.state !== 'revoked'
        )
      )
        throw Error('此服务已连接，请先查看现有连接。');
      if (current && !current.connected) {
        const canceled = await remote(
          current.origin,
          '/api/v1/device-access/authorization/cancel',
          { secret: current.secret }
        );
        if (!canceled.ok && canceled.status !== 404) throw Error('请先重试取消上一次授权。');
      }
      const response = await remote(origin, '/api/v1/device-access/authorization/start', {
        deviceName: deps.deviceName
      });
      if (!response.ok) throw Error('暂时无法发起授权，请确认企业提供的 KeeCo Web 地址。');
      const result = authorizationStartResultSchema.parse(await response.json());
      current = { ...result, origin, verificationUrl: `${origin}/device/authorize` };
      pending.set(ownerId, current);
      return {
        userCode: current.userCode,
        expiresAt: current.expiresAt,
        verificationUrl: current.verificationUrl,
        state: 'pending'
      };
    },
    async authorizationStatus(ownerId: string): Promise<AuthorizationStateOutcome> {
      const current = pending.get(ownerId);
      if (!current) return { state: 'idle' };
      if (current.connected) return { state: 'connected' };
      const response = await remote(current.origin, '/api/v1/device-access/authorization/status', {
        secret: current.secret
      });
      if (!response.ok) throw Error('暂时无法核验授权状态，请稍后重试。');
      const result = authorizationStateSchema.parse(await response.json());
      if (result.state !== 'approved') return { state: result.state };
      const code = { version: 1 as const, origin: current.origin, code: current.secret };
      await completeConnection(ownerId, code, 'connect', 'web-approved');
      current.connected = true;
      current.secret = '';
      return { state: 'connected' };
    },
    async authorizationCancel(ownerId: string): Promise<AuthorizationStateOutcome> {
      const current = pending.get(ownerId);
      if (!current) return { state: 'idle' };
      if (current.connected) return { state: 'connected' };
      const response = await remote(current.origin, '/api/v1/device-access/authorization/cancel', {
        secret: current.secret
      });
      if (!response.ok && response.status !== 404) throw Error('取消尚未确认，请重试。');
      pending.delete(ownerId);
      return { state: 'canceled' };
    },
    async connectWithCode(
      ownerId: string,
      input: z.infer<typeof deviceAuthorizationInputSchema>,
      action: 'preview' | 'connect'
    ) {
      const code = parseDeviceAuthorization(input.authorizationCode.trim());
      return completeConnection(ownerId, code, action, input.confirmAccountId);
    },
    async revokeConnection(ownerId: string, connectionId: string): Promise<RevokeOutcome> {
      const connection = (await deps.links.list(ownerId)).find((c) => c.id === connectionId);
      if (!connection) return { kind: 'missing' };
      if (connection.state === 'revoked') return { kind: 'revoked' };
      const pendingProof = await deps.links.revocationKey(connection);
      // No remote consume can start before the cancellation proof is persisted.
      // A keyring failure in that window must not leave an unrecoverable local link.
      if (!pendingProof && connection.state === 'connecting' && connection.deviceId === null) {
        await deps.links.finish(connection);
        return { kind: 'revoked' };
      }
      let proof: { key: string; code?: string } | null = pendingProof
        ? JSON.parse(pendingProof)
        : null;
      if (!proof) {
        const credential = await deps.credentials.outboundCredentialOf(connection.targetScope);
        if (credential?.kind === 'ok') proof = { key: credential.deviceKey };
      }
      if (!proof) return { kind: 'proof_unavailable' };
      await deps.links.suspend(connection, JSON.stringify(proof));
      try {
        await revoke(connection, proof);
        return { kind: 'revoked' };
      } catch {
        return { kind: 'revocation_pending' };
      }
    }
  };
}

export type DeviceAuthorizationFlow = ReturnType<typeof createDeviceAuthorizationFlow>;
