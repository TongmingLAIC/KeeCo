import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { HostFacts, SessionActivityAction } from '@keeco/contracts';
import type { ConnectorRegistry } from './registry.js';
import { hostRequirementDenial } from './registry.js';

/**
 * `@keeco/connections/tools`（§4.6）：从注册表生成 `connector.<id>.<operation>`
 * 工具描述符。生成作用域按宿主事实过滤（此设备不可用的连接器不进
 * 目录）；真正执行仍走封存派发（ExecutionCommand + 出站网关），描述符
 * 的 `run` 永远不会被直接调用。
 */

export interface ConnectorToolDescriptor {
  readonly id: string;
  readonly version: string;
  readonly sideEffect: 'none' | 'idempotent' | 'external-unknown';
  readonly title: string;
  readonly description?: string;
  readonly activity?: SessionActivityAction;
  readonly inputSchema: Record<string, unknown>;
  readonly connectorId: string;
  readonly providerTitle: string;
  readonly operationId: string;
}

/** 目录面：宿主可用 + 提供方已注册；连接是否存在不影响可见性。 */
export function connectorToolCapabilities(
  registry: Pick<ConnectorRegistry, 'connectorsAll' | 'providerOf'>,
  host: HostFacts
): readonly ConnectorToolDescriptor[] {
  const descriptors: ConnectorToolDescriptor[] = [];
  for (const connector of registry.connectorsAll()) {
    if (connector.applicationOnly || connector.bundlePermissionOnly) continue;
    const provider = registry.providerOf(connector.provider);
    if (!provider) continue;
    if (hostRequirementDenial(connector.hostRequirements, host)) continue;
    for (const operation of connector.operations) {
      if (connector.boundTool && !connector.boundTool(operation.id)) continue;
      descriptors.push({
        id: `connector.${connector.id}.${operation.id}`,
        version: operation.version,
        sideEffect: operation.effect,
        title: operation.title,
        description: operation.description ?? operation.title,
        ...(operation.activity ? { activity: operation.activity } : {}),
        inputSchema: operation.inputSchema,
        connectorId: connector.id,
        providerTitle: provider.title,
        operationId: operation.id
      });
    }
  }
  return descriptors;
}

declare module '@keeco/cordis' {
  interface Context {
    connectionTools: ConnectionToolsHost;
  }
}

export class ConnectionToolsHost extends Service {
  constructor(
    ctx: Context,
    private readonly registry: () => Pick<ConnectorRegistry, 'connectorsAll' | 'providerOf'> | null,
    private readonly host: () => HostFacts | null
  ) {
    super(ctx, 'connectionTools');
  }

  capabilities(): readonly ConnectorToolDescriptor[] {
    const registry = this.registry();
    const host = this.host();
    if (!registry || !host) return [];
    return connectorToolCapabilities(registry, host);
  }
}

/** 条目 `@keeco/connections/tools`（生成作用域，required）。 */
export function createConnectionsToolsPlugin(
  options: {
    registry?: () => Pick<ConnectorRegistry, 'connectorsAll' | 'providerOf'> | null;
    host?: () => HostFacts | null;
  } = {}
): Plugin.Object {
  return {
    name: 'keeco-connections-tools',
    apply(ctx) {
      new ConnectionToolsHost(ctx, options.registry ?? (() => null), options.host ?? (() => null));
    }
  };
}
