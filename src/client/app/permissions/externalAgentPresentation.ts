import { localizedAsset, type ExternalAgentAvailability } from '@keeco/contracts';
import type { AgentInputComposerAgent } from '@keeco/components/advanced';
import { externalAgentIcons } from '../../shared/assets/logos/coding-agents';

import { i18n } from '@keeco/shared/i18n';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export function externalAgentDisplay(agent: ExternalAgentAvailability) {
  return localizedAsset(agent, i18n.language || 'zh-CN');
}

export const agentStateLabels: Record<ExternalAgentAvailability['state'], string> = {
  'not-installed': '未安装',
  disabled: '已停用',
  unsupported: '暂不支持',
  'connection-required': '待连接',
  'configuration-required': '已检测到（待配置）',
  'login-required': '待登录',
  'authorization-required': '未启用',
  available: '可委托'
};

/** Bundle-version gated providers: unsupported means "version unverified", not a platform gate. */
const versionGatedProviders = ['zcode', 'workbuddy', 'kimi-work'];

/**
 * Status vocabulary split per the detection/delegation decoupling: detection
 * reports installed on every platform, so an agent blocked only by its
 * delegation gate (win32 codex/claude-code, non-darwin ACP, missing OS
 * isolation) reads as "detected" instead of "not supported".
 */
export function externalAgentStatusLabel(agent: ExternalAgentAvailability): string {
  if (
    agent.state === 'unsupported' &&
    agent.installed &&
    !versionGatedProviders.includes(agent.provider)
  )
    return interfaceCopy('已检测到（当前平台暂不支持委托）');
  return interfaceCopy(agentStateLabels[agent.state] ?? '待确认');
}

/** One presentation for home and session mention pickers. IDs are UI keys only. */
export function externalAgentOptions(
  agents: readonly ExternalAgentAvailability[]
): AgentInputComposerAgent[] {
  return agents
    .filter((agent) => agent.available)
    .map((agent) => ({
      id: `external:${agent.provider}`,
      name: externalAgentDisplay(agent).name,
      aliases: agent.aliases,
      iconUrl: agent.icon ?? externalAgentIcons[agent.provider],
      description: externalAgentDisplay(agent).description
    }));
}
