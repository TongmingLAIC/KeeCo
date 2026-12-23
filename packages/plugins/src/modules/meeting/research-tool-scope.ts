import {
  MEETING_RESEARCH_BUDGET,
  meetingOrganizationRequestSchema,
  meetingResearchBasisSchema
} from '@keeco/contracts';
import type { SessionExecutionPort, SessionInputRecord } from '@keeco/session';
import { meetingTools } from './tool-contract.js';
import { sessionAttachmentReader } from '../../libraries/evidence/attachment-tool.js';

export const meetingResearchTools = [
  meetingTools.read,
  'session.evidence.read',
  sessionAttachmentReader.id,
  'tools.load',
  'agent.finish',
  'skill.read'
] as const;

const tools = (nativeTools: readonly string[]) =>
  nativeTools.filter((id) => (meetingResearchTools as readonly string[]).includes(id));

const organizationTools: readonly string[] = ['tools.load', ...Object.values(meetingTools)];

function organizationBoundToSession(ceiling: unknown, sessionId: string | undefined) {
  const request = meetingOrganizationRequestSchema.safeParse(
    (ceiling as { meetingOrganization?: unknown } | null)?.meetingOrganization
  );
  return request.success && request.data.sessionId === sessionId;
}

export function meetingServiceToolScope(
  input: Parameters<SessionExecutionPort['preflight']>[0],
  nativeTools: readonly string[]
) {
  const organizer = input.actor.type === 'service' && input.actor.id === 'meeting-organizer';
  const recordedRequest = (
    input.actor.authorityCeiling as { meetingOrganization?: unknown } | undefined
  )?.meetingOrganization;
  if (organizer || recordedRequest !== undefined) {
    if (
      !organizer ||
      !organizationBoundToSession(input.actor.authorityCeiling, input.sessionId) ||
      input.executionOptions?.taskMode !== 'execute' ||
      input.parentRunId ||
      input.agentId ||
      input.agents?.length ||
      input.externalAgent ||
      input.plugins?.length ||
      input.connectors?.length ||
      input.skills?.length ||
      input.runtimeMode
    )
      return { kind: 'refused' as const, reason: 'meeting_organization_authorization_invalid' };
    return {
      kind: 'restricted' as const,
      tools: organizationTools.filter((id) => nativeTools.includes(id))
    };
  }
  return meetingResearchScope(input, nativeTools);
}

export function meetingResearchScope(
  input: Parameters<SessionExecutionPort['preflight']>[0],
  nativeTools: readonly string[]
) {
  const owned = input.actor.type === 'service' && input.actor.id === 'meeting-research';
  const basis = (input.actor.authorityCeiling as { meetingResearch?: unknown } | undefined)
    ?.meetingResearch;
  if (!owned && basis === undefined) return null;
  if (
    !owned ||
    !meetingResearchBasisSchema.safeParse(basis).success ||
    !input.sessionId ||
    input.executionOptions?.taskMode !== 'ask' ||
    input.parentRunId ||
    input.agentId ||
    input.agents?.length ||
    input.externalAgent ||
    input.plugins?.length ||
    input.connectors?.length ||
    input.skills?.length ||
    input.runtimeMode
  )
    return { kind: 'refused' as const, reason: 'meeting_research_authorization_invalid' };
  return {
    kind: 'restricted' as const,
    tools: tools(nativeTools),
    budget: MEETING_RESEARCH_BUDGET
  };
}

export function meetingServiceFirstInputTools(
  input: SessionInputRecord,
  nativeTools: readonly string[]
) {
  if (input.actorType === 'service' && input.actorId === 'meeting-organizer')
    return organizationBoundToSession(input.authorityCeiling, input.sessionId)
      ? organizationTools.filter((id) => nativeTools.includes(id))
      : [];
  return input.actorType === 'service' &&
    input.actorId === 'meeting-research' &&
    meetingResearchBasisSchema.safeParse(
      (input.authorityCeiling as { meetingResearch?: unknown } | null)?.meetingResearch
    ).success
    ? tools(nativeTools)
    : null;
}
