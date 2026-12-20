import {
  EXTERNAL_AGENT_MODEL_CONTENT_POLICY,
  EXTERNAL_AGENT_GATEWAY_CONTENT_POLICY,
  type ExternalAgentAvailability
} from '@keeco/contracts';
import type { DesktopExternalAgentSetup } from './setup.js';

/** Provider-specific connection state; the host still decides execution authorization. */
export async function externalAgentConnectionAvailability(
  agent: ExternalAgentAvailability,
  accountId: string,
  setup?: Pick<DesktopExternalAgentSetup, 'view' | 'check'>
): Promise<ExternalAgentAvailability> {
  const gatewayModel =
    setup &&
    agent.available &&
    ['deepseek-harness', 'openclaw', 'hermes-agent'].includes(agent.provider) &&
    (await setup.view(accountId, agent.provider)).authMode === 'keeco';
  agent = {
    ...agent,
    modelContentPolicy: gatewayModel
      ? EXTERNAL_AGENT_GATEWAY_CONTENT_POLICY
      : EXTERNAL_AGENT_MODEL_CONTENT_POLICY
  };
  if (
    setup &&
    agent.available &&
    !['deepseek-harness', 'openclaw', 'hermes-agent'].includes(agent.provider)
  ) {
    let state = await setup.view(accountId, agent.provider);
    // A stale local-auth view (e.g. after the provider CLI signed out) reads as
    // unauthenticated; one active re-check falls back to the view on failure so
    // availability reflects the real CLI state instead of the cached one.
    if (state.authMode === 'local' && !['signed-in', 'configured'].includes(state.authentication))
      state = await setup
        .check(accountId, agent.provider)
        .catch(() => setup.view(accountId, agent.provider));
    if (!['signed-in', 'configured'].includes(state.authentication))
      return {
        ...agent,
        available: false,
        state:
          state.authMode === 'local' && state.message
            ? 'connection-required'
            : ['opencode', 'zcode', 'workbuddy'].includes(agent.provider)
              ? 'configuration-required'
              : 'login-required',
        authentication: state.authentication,
        message: state.message
          ? state.message
          : ['opencode', 'zcode', 'workbuddy'].includes(agent.provider)
            ? '请先配置模型服务地址、API Key 和模型，再允许委托任务'
            : '请先登录并检查连接，再允许委托任务'
      };
    agent = {
      ...agent,
      authentication: state.authentication,
      message:
        state.authentication === 'configured'
          ? '连接与模型已配置；实际模型访问将在任务中验证'
          : '已登录；可在会话中选择此智能体委托任务'
    };
  }

  return agent;
}
