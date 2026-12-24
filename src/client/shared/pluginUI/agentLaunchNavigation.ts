import { appStoreSessionSelectionSchema } from '@keeco/contracts';

export interface AgentLaunchSummary {
  id: string;
  name: string;
  installationId?: string;
  installationRevisionId?: string;
  subtitle?: string;
  avatarUrl?: string;
}

export interface AgentMentionNavigationState {
  mentionAgent: AgentLaunchSummary;
}

export function agentMentionNavigationState(
  agent: AgentLaunchSummary
): AgentMentionNavigationState {
  return { mentionAgent: agent };
}

export function readAgentMentionNavigationState(state: unknown): AgentLaunchSummary | undefined {
  if (!isRecord(state) || !isRecord(state.mentionAgent)) return undefined;
  const id = stringValue(state.mentionAgent.id);
  const name = stringValue(state.mentionAgent.name);
  if (!id || !name) return undefined;
  const installationId = state.mentionAgent.installationId;
  const installationRevisionId = state.mentionAgent.installationRevisionId;
  if (
    ('installationId' in state.mentionAgent || 'installationRevisionId' in state.mentionAgent) &&
    !appStoreSessionSelectionSchema.safeParse({
      agentId: id,
      agentInstallationId: installationId,
      agentInstallationRevisionId: installationRevisionId,
      skills: []
    }).success
  )
    return undefined;
  return {
    id,
    name,
    ...(typeof installationId === 'string' ? { installationId } : {}),
    ...(typeof installationRevisionId === 'string' ? { installationRevisionId } : {}),
    subtitle: stringValue(state.mentionAgent.subtitle),
    avatarUrl: stringValue(state.mentionAgent.avatarUrl)
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
