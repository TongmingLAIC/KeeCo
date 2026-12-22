import {
  externalAgentNames,
  type ExternalAgentAvailability,
  type ExternalAgentProvider
} from '@keeco/contracts';
import {
  claudeCodeLogoUrl,
  codexLogoUrl,
  cursorLogoUrl,
  deepseekLogoUrl,
  hermesAgentLogoUrl,
  kimiWorkLogoUrl,
  openclawLogoUrl,
  opencodeLogoUrl,
  workbuddyLogoUrl,
  zcodeLogoUrl
} from '..';

export const externalAgentIcons: Record<ExternalAgentProvider, string> = {
  codex: codexLogoUrl,
  cursor: cursorLogoUrl,
  'kimi-work': kimiWorkLogoUrl,
  'claude-code': claudeCodeLogoUrl,
  opencode: opencodeLogoUrl,
  zcode: zcodeLogoUrl,
  workbuddy: workbuddyLogoUrl,
  'deepseek-harness': deepseekLogoUrl,
  openclaw: openclawLogoUrl,
  'hermes-agent': hermesAgentLogoUrl
};

export function externalAgentIcon(agent: Pick<ExternalAgentAvailability, 'provider' | 'icon'>) {
  return agent.icon ?? externalAgentIcons[agent.provider];
}

/** Keep the displayed name and avatar bound to the same provider across entry points. */
export function externalAgentProfile(provider: unknown): { name: string; avatarUrl?: string } {
  if (typeof provider !== 'string' || !Object.hasOwn(externalAgentIcons, provider)) {
    return { name: '外部智能体' };
  }
  const source = provider as ExternalAgentProvider;
  return { name: externalAgentNames[source], avatarUrl: externalAgentIcons[source] };
}
