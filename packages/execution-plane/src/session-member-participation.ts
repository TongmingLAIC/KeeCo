import type { SessionDelegationRecord } from '@keeco/session/portable';

/** The capability runs as its human grant holder. The parent Run, not that principal,
 * issued a tool delegation. Selections instead belong to the actor who submitted them. */
export function sessionMemberFacts(row: SessionDelegationRecord) {
  const ceiling = row.authorityCeiling as {
    sessionPlan?: unknown;
    revisionTask?: boolean;
    agentSelection?: { agentId: string }[];
  } | null;
  const selected = ceiling?.agentSelection?.length === 1 ? ceiling.agentSelection[0] : undefined;
  const selectedAtAdmission =
    row.context.participation === 'selection' ||
    (row.id.startsWith('agent:') && selected && row.id.endsWith(':' + selected.agentId));
  const parentIssued =
    row.context.participation === 'parent-run' ||
    ceiling?.revisionTask ||
    row.id.startsWith('delegation:' + row.parentRunId + ':');
  const participation =
    selectedAtAdmission && selected
      ? row.createdByType === 'agent' && row.createdById === selected.agentId
        ? { kind: 'self' }
        : { kind: 'assigned', actorType: row.createdByType, actorId: row.createdById }
      : parentIssued
        ? { kind: 'delegated', runId: row.parentRunId, depth: row.depth }
        : { kind: 'unknown' };
  return {
    participantKind: ceiling?.sessionPlan ? 'graph' : 'agent',
    participation,
    ...(selectedAtAdmission && selected ? { memberAgentId: selected.agentId } : {}),
    ...(typeof row.context.inputs.role === 'string'
      ? { memberRole: row.context.inputs.role.slice(0, 80) }
      : {})
  };
}
