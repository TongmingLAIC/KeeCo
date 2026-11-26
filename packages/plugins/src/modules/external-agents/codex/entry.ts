import { hostedPlugin } from '@keeco/plugin-metadata/host';
import {
  createConnectionPlugin,
  type ExternalConnectionPlugin,
  type SharedPluginInput
} from '../connection-plugin.js';
import {
  CodexConnection,
  CODEX_RUN_CAPABILITY,
  CODEX_STATUS_CAPABILITY,
  CODEX_RECONCILE_CAPABILITY,
  type CodexConnectionConfig,
  type CodexRpcFactory
} from '../codex.js';
import type { ExternalConnectionHost } from '../plugin-host.js';

export function createCodexCordisPlugin(
  input: SharedPluginInput & {
    config: CodexConnectionConfig;
    resolveConfig?: (ownerId: string) => Promise<CodexConnectionConfig>;
    factory?: CodexRpcFactory;
  }
): ExternalConnectionPlugin {
  return createConnectionPlugin({
    ...input,
    provider: 'Codex',
    memoryProvider: 'codex',
    projectFiles: true,
    ...(input.resolveConfig
      ? {
          refresh: async (ownerId: string) =>
            new CodexConnection(
              await input.resolveConfig!(ownerId),
              input.store,
              input.factory,
              input.environment
            )
        }
      : {}),
    service: 'codexConnection',
    name: 'keeco-codex-connection',
    capabilities: {
      run: CODEX_RUN_CAPABILITY,
      status: CODEX_STATUS_CAPABILITY,
      reconcile: CODEX_RECONCILE_CAPABILITY
    },
    create: () =>
      new CodexConnection(
        input.config,
        input.store.forProvider('codex'),
        input.factory,
        input.environment
      ),
    runDescription:
      '通过 Codex App Server 委托任务；已关联的原生会话由 Codex 恢复上下文。访问已有项目须经 KeeCo 目录授权，文件修改通过受控 MCP 执行并逐次审批；可申请读取或更新当前授权范围内的 KeeCo 记忆，每次披露和修改须单独批准；不自动共享其他会话。',
    reconcileDescription:
      '核对本会话中结果未知的 Codex 任务，只查询已绑定的外部任务，不重试、不重新执行。无法确认时继续保留未知状态。'
  });
}

export function createPlugin(host: ExternalConnectionHost) {
  return createCodexCordisPlugin({
    ...host.shared,
    config: host.configured.codex ?? host.fallback('codex'),
    resolveConfig: (owner) => host.configuration(owner, 'codex')
  });
}

export default hostedPlugin('@keeco/plugins/codex', createPlugin);
