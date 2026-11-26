import { hostedPlugin } from '@keeco/plugin-metadata/host';
import {
  createConnectionPlugin,
  type ExternalConnectionPlugin,
  type SharedPluginInput
} from '../connection-plugin.js';
import {
  ClaudeConnection,
  CLAUDE_RUN_CAPABILITY,
  CLAUDE_STATUS_CAPABILITY,
  CLAUDE_RECONCILE_CAPABILITY,
  type ClaudeConnectionConfig,
  type ClaudeProcessRunner
} from '../claude.js';
import type { ExternalConnectionHost } from '../plugin-host.js';

export function createClaudeCordisPlugin(
  input: SharedPluginInput & {
    config: ClaudeConnectionConfig;
    resolveConfig?: (ownerId: string) => Promise<ClaudeConnectionConfig>;
    runner?: ClaudeProcessRunner;
  }
): ExternalConnectionPlugin {
  return createConnectionPlugin({
    ...input,
    provider: 'Claude Code',
    memoryProvider: 'claude-code',
    ...(input.resolveConfig
      ? {
          refresh: async (ownerId: string) =>
            new ClaudeConnection(
              await input.resolveConfig!(ownerId),
              input.store,
              input.runner,
              input.environment
            )
        }
      : {}),
    service: 'claudeConnection',
    name: 'keeco-claude-code-connection',
    capabilities: {
      run: CLAUDE_RUN_CAPABILITY,
      status: CLAUDE_STATUS_CAPABILITY,
      reconcile: CLAUDE_RECONCILE_CAPABILITY
    },
    create: () => new ClaudeConnection(input.config, input.store, input.runner, input.environment),
    runDescription:
      '通过桌面 Claude Code 连接委托任务。仅允许本会话任务目录的读取及配置许可的文件编辑，命令执行和权限提升关闭。API Key 连接可申请逐次批准的 KeeCo 记忆读写；OAuth 连接仍只使用明确提供的任务材料。不自动同步其他应用历史。',
    reconcileDescription:
      '检查本会话 Claude Code 的未知任务记录，不重试、不恢复执行。当前接口不能查询丢失的终态，无法确认的任务继续保留未知状态。'
  });
}

export function createPlugin(host: ExternalConnectionHost) {
  return createClaudeCordisPlugin({
    ...host.shared,
    config: host.configured.claudeCode ?? host.fallback('claude-code'),
    resolveConfig: (owner) => host.configuration(owner, 'claude-code')
  });
}

export default hostedPlugin('@keeco/plugins/claude-code', createPlugin);
