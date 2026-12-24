import { derivationSourceAllowed, readingPositionOf } from '@keeco/session/portable';
import type { SqliteStatement } from '@keeco/storage';
import type { SessionTitleSourceFact } from './session-title-generation.js';

export type SessionSourceAccessStore = Pick<
  import('@keeco/session/portable').SessionStore,
  'getSession' | 'listMemberships'
>;

export interface SessionTitleDispatchInput {
  readonly tenantId: string;
  readonly userId: string;
  readonly sourceSessionId: string;
  readonly sourceEvidence: {
    readonly inputs: readonly SessionTitleSourceFact[];
    readonly output: SessionTitleSourceFact | null;
  };
}

export interface SessionTitleSourceSnapshot {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly lifecycle: string;
  readonly policyRevision: number;
  readonly nextInputSeq: number;
  readonly member: {
    readonly principalId: string;
    readonly role: string;
    readonly historyGrant: boolean;
    readonly historyFromInputSeq: number | null;
  } | null;
}

/**
 * Membership changes advance policy_revision. The history floor may also
 * depend on the input head and the active member's original grant.
 */
export const sessionTitleSourceSnapshotStatements = (
  snapshot: SessionTitleSourceSnapshot
): readonly SqliteStatement[] => [
  {
    sql: 'SELECT 1 FROM sessions WHERE id=? AND tenant_id=? AND lifecycle=? AND policy_revision=? AND next_input_seq=?',
    params: [
      snapshot.sessionId,
      snapshot.tenantId,
      snapshot.lifecycle,
      snapshot.policyRevision,
      snapshot.nextInputSeq
    ],
    expectRows: 1
  },
  ...(snapshot.member
    ? [
        {
          sql: "SELECT 1 FROM session_memberships WHERE session_id=? AND tenant_id=? AND principal_type='human' AND principal_id=? AND status='active' AND role=? AND history_grant=? AND history_from_input_seq IS ?",
          params: [
            snapshot.sessionId,
            snapshot.tenantId,
            snapshot.member.principalId,
            snapshot.member.role,
            snapshot.member.historyGrant ? 1 : 0,
            snapshot.member.historyFromInputSeq
          ],
          expectRows: 1
        }
      ]
    : [])
];

export async function sessionTitleSourceSnapshot(
  store: SessionSourceAccessStore,
  input: SessionTitleDispatchInput,
  localWorkspaceId?: string
): Promise<SessionTitleSourceSnapshot | null> {
  const scope = { tenantId: input.tenantId };
  const session = await store.getSession(scope, input.sourceSessionId);
  if (!session || session.lifecycle === 'tombstoned') return null;
  if (
    localWorkspaceId !== undefined &&
    (session.workspaceId !== localWorkspaceId ||
      session.ownerType !== 'human' ||
      session.ownerId !== input.userId)
  )
    return null;
  const memberships = await store.listMemberships(scope, input.sourceSessionId);
  const member =
    memberships.find(
      (row) =>
        row.principalType === 'human' && row.principalId === input.userId && row.status === 'active'
    ) ?? null;
  const position = readingPositionOf(session, memberships, 'human', input.userId);
  if (!position) return null;
  const facts = [
    ...input.sourceEvidence.inputs,
    ...(input.sourceEvidence.output ? [input.sourceEvidence.output] : [])
  ];
  // A members-visible title must have a readable source for every prompt line.
  if (!facts.length) return null;
  for (const fact of facts) {
    if (!derivationSourceAllowed(position, 'members', fact.audience, fact.inputSeq)) return null;
  }
  return {
    tenantId: input.tenantId,
    sessionId: input.sourceSessionId,
    lifecycle: session.lifecycle,
    policyRevision: session.policyRevision,
    nextInputSeq: session.nextInputSeq,
    member: member
      ? {
          principalId: member.principalId,
          role: member.role,
          historyGrant: member.historyGrant,
          historyFromInputSeq: member.historyFromInputSeq ?? null
        }
      : null
  };
}
