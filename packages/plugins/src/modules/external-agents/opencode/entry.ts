import { hostedPlugin } from '@keeco/plugin-metadata/host';
import {
  createConnectionPlugin,
  type ExternalConnectionPlugin,
  type SharedPluginInput
} from '../connection-plugin.js';
import {
  OpenCodeConnection,
  OPENCODE_RUN_CAPABILITY,
  OPENCODE_STATUS_CAPABILITY,
  OPENCODE_RECONCILE_CAPABILITY,
  type OpenCodeConnectionConfig,
  type OpenCodeHostFactory
} from '../opencode.js';
import type { ExternalConnectionHost } from '../plugin-host.js';

export function createOpenCodeCordisPlugin(
  input: SharedPluginInput & {
    config: OpenCodeConnectionConfig;
    resolveConfig?: (ownerId: string) => Promise<OpenCodeConnectionConfig>;
    factory?: OpenCodeHostFactory;
  }
): ExternalConnectionPlugin {
  return createConnectionPlugin({
    ...input,
    provider: 'OpenCode',
    ...(input.resolveConfig
      ? {
          refresh: async (ownerId: string) =>
            new OpenCodeConnection(await input.resolveConfig!(ownerId), input.store, input.factory)
        }
      : {}),
    service: 'openCodeConnection',
    name: 'keeco-opencode-connection',
    capabilities: {
      run: OPENCODE_RUN_CAPABILITY,
      status: OPENCODE_STATUS_CAPABILITY,
      reconcile: OPENCODE_RECONCILE_CAPABILITY
    },
    create: () => new OpenCodeConnection(input.config, input.store, input.factory),
    runDescription:
      '通过桌面 OpenCode ACP 连接委托明确的任务材料。由宿主隔离文件和网络访问；不自动同步记忆或其他应用历史。权限提升请求默认拒绝。',
    reconcileDescription:
      '检查本会话 OpenCode 未知任务记录；ACP v1 不提供丢失终态查询，无法确认时继续保留未知，不重新执行。'
  });
}

export function createPlugin(host: ExternalConnectionHost) {
  return createOpenCodeCordisPlugin({
    ...host.shared,
    config: host.configured.opencode ?? { ...host.fallback('opencode'), egressHosts: [] },
    resolveConfig: async (owner) => {
      const config = await host.configuration(owner, 'opencode');
      if (!('egressHosts' in config)) throw new Error('external_agent_runtime_required');
      return { ...config, egressHosts: config.egressHosts ?? [] };
    }
  });
}

export default hostedPlugin('@keeco/plugins/opencode', createPlugin);
