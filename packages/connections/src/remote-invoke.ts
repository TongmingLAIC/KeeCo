import { newEntityId } from '@keeco/ids';
import { connectionIndexViewSchema, decisionSchema, type OwnerScopeRef } from '@keeco/contracts';
import { ConnectionInvokeError, type RemoteInvokeChannel } from './resolve-invoke.js';

/** Host-owned account link plus its current outbound credential. No provider secret crosses hosts. */
export interface RemoteCloudTarget {
  readonly linkId: string | null;
  readonly origin: string | null;
  readonly credential:
    | { readonly kind: 'ok'; readonly deviceKey: string }
    | { readonly kind: 'unavailable'; readonly reason: string }
    | null;
}
export interface HttpRemoteInvokeOptions {
  readonly targetFor: (input: {
    scope: OwnerScopeRef;
    linkId: string;
  }) => Promise<RemoteCloudTarget>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}
export interface HttpRemoteIndexOptions extends HttpRemoteInvokeOptions {
  readonly linkIdsFor: (scope: OwnerScopeRef) => Promise<readonly string[]>;
}

/** A link stores an origin, never an arbitrary URL or embedded credential. */
export function remoteConnectionOrigin(value: string): string {
  const url = new URL(value);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new ConnectionInvokeError('connection_forbidden', '连接服务地址无效');
  return url.origin;
}

async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: (() => void) | undefined;
  try {
    if (signal.aborted) {
      void work.catch(() => undefined);
      throw new ConnectionInvokeError('connector_invocation_failed', '远端调用已取消或超时');
    }
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        stop = () =>
          reject(new ConnectionInvokeError('connector_invocation_failed', '远端调用已取消或超时'));
        signal.addEventListener('abort', stop, { once: true });
      })
    ]);
  } finally {
    if (stop) signal.removeEventListener('abort', stop);
  }
}
function requireTarget(
  target: RemoteCloudTarget,
  linkId: string
): { origin: string; deviceKey: string } {
  if (!target.origin || !target.linkId)
    throw new ConnectionInvokeError('connection_required', '该账号连接已断开或不可用');
  if (target.linkId !== linkId)
    throw new ConnectionInvokeError('connection_forbidden', '账号连接已变化，请重新选择');
  if (!target.credential || target.credential.kind !== 'ok')
    throw new ConnectionInvokeError('authorization_offline', '设备凭据不可用');
  return { origin: remoteConnectionOrigin(target.origin), deviceKey: target.credential.deviceKey };
}
async function currentTarget(
  options: HttpRemoteInvokeOptions,
  scope: OwnerScopeRef,
  linkId: string,
  signal: AbortSignal
) {
  try {
    return requireTarget(await bounded(options.targetFor({ scope, linkId }), signal), linkId);
  } catch (error) {
    if (error instanceof ConnectionInvokeError) throw error;
    throw new ConnectionInvokeError('authorization_offline', '账号连接不可用');
  }
}

export function createHttpRemoteInvokeChannel(
  options: HttpRemoteInvokeOptions
): RemoteInvokeChannel {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async invoke(input) {
      const signal = AbortSignal.any([
        AbortSignal.timeout(options.timeoutMs ?? 30_000),
        ...(input.signal ? [input.signal] : [])
      ]);
      const target = await currentTarget(options, input.scope, input.linkId, signal);
      const body = JSON.stringify({
        connectorId: input.connectorId,
        connectionId: input.connectionId,
        operationId: input.operationId,
        ...(input.operationVersion ? { operationVersion: input.operationVersion } : {}),
        input: input.input
      });
      const current = await currentTarget(options, input.scope, input.linkId, signal);
      if (current.origin !== target.origin)
        throw new ConnectionInvokeError('connection_forbidden', '账号连接地址已变化');
      signal.throwIfAborted();
      input.beforeSend?.();
      input.markEffectStarted?.();
      let response: Response;
      try {
        response = await bounded(
          fetchImpl(`${current.origin}/api/v1/connections/remote/invoke`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${current.deviceKey}`,
              'content-type': 'application/json'
            },
            body,
            signal,
            redirect: 'manual'
          }),
          signal
        );
      } catch {
        throw new ConnectionInvokeError(
          signal.aborted ? 'connector_invocation_failed' : 'authorization_offline',
          signal.aborted ? '远端调用已取消或超时' : '云端不可达，调用结果尚未确认'
        );
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new ConnectionInvokeError('authorization_offline', '连接服务重定向被拒绝');
      }
      let payload: {
        outcome?: unknown;
        output?: unknown;
        connection?: unknown;
        decision?: unknown;
        error?: { code?: unknown; message?: unknown };
      };
      try {
        payload = (await bounded(response.json(), signal)) as typeof payload;
      } catch {
        throw new ConnectionInvokeError('authorization_offline', '云端返回了无法解析的响应');
      }
      if (!payload || typeof payload !== 'object')
        throw new ConnectionInvokeError(
          'connector_invocation_failed',
          '云端返回了不完整的调用结果'
        );
      if (!response.ok) {
        const code = payload.error?.code;
        if (code === 'connector_operation_updated')
          throw new ConnectionInvokeError(
            'connector_operation_updated',
            '操作已更新，请重新发起',
            409
          );
        if (code === 'connection_required' || code === 'connection_scope')
          throw new ConnectionInvokeError('connection_required', '远端连接需要授权');
        if (code === 'unauthenticated' || code === 'connection_forbidden')
          throw new ConnectionInvokeError('connection_forbidden', '远端连接拒绝访问');
        if (code === 'authorization_refused' || code === 'authorization_offline')
          throw new ConnectionInvokeError('authorization_offline', '远端授权不可用');
        throw new ConnectionInvokeError('connector_invocation_failed', '远端连接调用失败');
      }
      const connection = connectionIndexViewSchema.safeParse(payload.connection);
      const decision = decisionSchema.safeParse(payload.decision);
      if (
        payload.outcome !== 'succeeded' ||
        !connection.success ||
        connection.data.connectionId !== input.connectionId ||
        connection.data.providerId !== input.providerId ||
        !decision.success ||
        decision.data.effect !== 'allow' ||
        (decision.data.expiresAt !== null && !(Date.parse(decision.data.expiresAt) > Date.now()))
      )
        throw new ConnectionInvokeError(
          'connector_invocation_failed',
          '云端返回了不匹配或未授权的调用结果'
        );
      const live = await currentTarget(options, input.scope, input.linkId, signal);
      if (live.origin !== target.origin)
        throw new ConnectionInvokeError('connection_forbidden', '账号连接地址已变化');
      if (decision.data.expiresAt !== null && !(Date.parse(decision.data.expiresAt) > Date.now()))
        throw new ConnectionInvokeError('authorization_refused', '远端授权已过期');
      return { output: payload.output, connection: connection.data, decision: decision.data };
    }
  };
}

export interface RemoteCatalogEntry {
  readonly linkId: string;
  readonly connectionId: string;
  readonly providerId: string;
  readonly label: string;
}
export function createHttpRemoteConnectionIndex(options: HttpRemoteIndexOptions): {
  listVisible(
    tenantId: string,
    userId: string,
    providerId: string
  ): Promise<readonly RemoteCatalogEntry[]>;
} {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async listVisible(tenantId, userId, providerId) {
      const scope = { tenantId, userId };
      const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000);
      let linkIds: string[];
      try {
        linkIds = [...new Set(await bounded(options.linkIdsFor(scope), signal))];
      } catch {
        return [];
      }
      const entries: RemoteCatalogEntry[] = [];
      for (const linkId of linkIds) {
        if (signal.aborted) break;
        try {
          const target = await currentTarget(options, scope, linkId, signal);
          const current = await currentTarget(options, scope, linkId, signal);
          if (current.origin !== target.origin) continue;
          const response = await bounded(
            fetchImpl(
              `${current.origin}/api/v1/connections/remote?providerId=${encodeURIComponent(providerId)}`,
              {
                headers: { authorization: `Bearer ${current.deviceKey}` },
                signal,
                redirect: 'manual'
              }
            ),
            signal
          );
          if (!response.ok) {
            await response.body?.cancel();
            continue;
          }
          const payload = (await bounded(response.json(), signal)) as { connections?: unknown };
          if (!payload || !Array.isArray(payload.connections)) continue;
          const live = await currentTarget(options, scope, linkId, signal);
          if (live.origin !== current.origin) continue;
          const seen = new Set<string>();
          for (const entry of payload.connections) {
            if (typeof entry !== 'object' || entry === null) continue;
            const row = entry as Record<string, unknown>;
            if (
              typeof row.connectionId !== 'string' ||
              !row.connectionId ||
              row.providerId !== providerId ||
              seen.has(row.connectionId)
            )
              continue;
            seen.add(row.connectionId);
            entries.push({
              linkId,
              connectionId: row.connectionId,
              providerId,
              label: typeof row.label === 'string' ? row.label : providerId
            });
          }
        } catch {
          /* An unavailable directory confers no usable references. Invocation revalidates. */
        }
      }
      return entries;
    }
  };
}

/**
 * 企业来源缓存（§7.5.4）：远端结果按企业（租户）暂存，断开连接或离开
 * 企业时整体清除。有界内存实现——缓存是断网时的读回便利，不是权威，
 * 永远不作为绕过云端授权的依据。
 */
export class EnterpriseOriginCache {
  private readonly entries = new Map<string, Map<string, { at: string; output: unknown }>>();
  constructor(private readonly capacityPerTenant = 200) {}

  store(tenantId: string, key: string, output: unknown): void {
    let bucket = this.entries.get(tenantId);
    if (!bucket) {
      bucket = new Map();
      this.entries.set(tenantId, bucket);
    }
    if (bucket.size >= this.capacityPerTenant && !bucket.has(key)) {
      const oldest = bucket.keys().next().value;
      if (oldest !== undefined) bucket.delete(oldest);
    }
    bucket.set(key, { at: new Date().toISOString(), output });
  }

  lookup<T>(tenantId: string, key: string): { at: string; output: T } | null {
    const bucket = this.entries.get(tenantId);
    const entry = bucket?.get(key);
    return entry ? { at: entry.at, output: entry.output as T } : null;
  }

  /** 断开该企业的账号关联或离开企业时清除（§7.5.4）。 */
  clear(tenantId: string): void {
    this.entries.delete(tenantId);
  }

  clearAll(): void {
    this.entries.clear();
  }
}

/** 远端调用的调用事实：不是本机 run，云端按引用记账。 */
export function remoteCallAuthority(): { runId: string; callId: string } {
  return { runId: 'remote', callId: newEntityId() };
}
