import type { Context } from '@keeco/cordis';
import type { ConnectorDefinition, ProviderDefinition } from './registry.js';

/** A provider and all its declared operations have a single installation lifetime. */
export function mountAccountProvider(
  ctx: Context,
  provider: ProviderDefinition | string,
  adapters: readonly ConnectorDefinition[]
): () => void {
  const id = typeof provider === 'string' ? provider : provider.id;
  const disposers = typeof provider === 'string' ? [] : [ctx.connections.provider(provider)];
  const close = () => {
    for (const dispose of disposers.splice(0).reverse()) dispose();
  };
  try {
    for (const adapter of adapters) {
      if (adapter.provider !== id)
        throw new Error('Account operation belongs to another provider: ' + adapter.id);
      disposers.push(ctx.connections.connector(adapter));
    }
    return close;
  } catch (error) {
    close();
    throw error;
  }
}

export type ConnectionInvokeErrorCode =
  | 'connector_unknown'
  | 'operation_unknown'
  | 'connector_operation_updated'
  | 'connector_canceled'
  | 'host_unsupported'
  | 'provider_missing'
  | 'connection_required'
  | 'connection_forbidden'
  | 'connection_reauth'
  | 'connection_scope'
  | 'connection_expired'
  | 'authorization_refused'
  | 'authorization_offline'
  | 'connector_invocation_failed';

export class ConnectionInvokeError extends Error {
  constructor(
    readonly code: ConnectionInvokeErrorCode,
    message: string,
    /** 授权端口给出的 HTTP 可映射状态（403/401/409…）。 */
    readonly status?: number
  ) {
    super(message);
    this.name = 'ConnectionInvokeError';
  }
}
