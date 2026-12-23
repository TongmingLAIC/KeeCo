import type { SessionMembershipRecord } from './domain.js';
import type { AppendEventInput, MembershipChangeAudit } from './ports.js';

export function membershipEvent(
  member: SessionMembershipRecord,
  kind: 'invited' | 'removed',
  policyRevision: number,
  audit: MembershipChangeAudit,
  now: Date
): AppendEventInput {
  const eventId = `member:${member.principalType}:${member.principalId}:${kind}:${policyRevision}`;
  return {
    eventId,
    type: `member.${kind}`,
    source: { kind: 'session', id: member.sessionId, eventId },
    actor: audit.actor,
    payload: {
      principalType: member.principalType,
      principalId: member.principalId,
      role: member.role,
      historyGrant: member.historyGrant,
      historyFromInputSeq: member.historyFromInputSeq,
      policyRevision,
      ...(audit.reason === undefined ? {} : { reason: audit.reason }),
      ...(audit.self === undefined ? {} : { self: audit.self })
    },
    occurredAt: now
  };
}
