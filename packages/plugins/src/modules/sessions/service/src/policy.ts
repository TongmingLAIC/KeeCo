import type { SessionActorRef } from './admission.js';
import { effectiveRole, type SessionRecord } from './domain.js';
import type { SessionMembershipRecord } from './domain.js';
import type { SessionStore, SessionTenantScope } from './ports.js';

export function privateCalendarOwner(
  session: SessionRecord,
  members: SessionMembershipRecord[],
  principalId: string
): boolean {
  return (
    session.ownerType === 'human' &&
    session.ownerId === principalId &&
    !members.some(
      (member) =>
        member.principalType === 'human' &&
        member.principalId !== principalId &&
        member.status !== 'removed'
    )
  );
}

/**
 * US08 the ONE audience gate (contract §6): model inputs, summaries,
 * retrieval, logs, exports and streams all decide visibility through the
 * predicates in this module — never through role names at call sites and
 * never through the model's own discretion. 私密信息不靠模型自律保护:
 * content the reader may not emit toward an audience is never handed to a
 * context that derives output for that audience in the first place.
 *
 * The durable derivation (membership → reading position) lives here once:
 * - audience rank: viewer/reviewer read as 'members', editor as 'editors',
 *   owner as 'owner' — matching the event tail's cursor binding;
 * - history boundary: a full grant sees everything; otherwise inputs are
 *   visible only from the recorded seq onward; a member with no recorded
 *   boundary sees nothing prior to the current head (least visibility).
 */

export type SessionAudience = 'members' | 'editors' | 'owner';

export interface ReadingPosition {
  readonly audience: SessionAudience;
  /**
   * First visible input seq; 0 = no boundary (full history under the
   * audience rank). Derived, never guessed: absent data narrows.
   */
  readonly historyFromInputSeq: number;
}

const AUDIENCE_RANK: Record<SessionAudience, number> = { members: 0, editors: 1, owner: 2 };

export const audienceRank = (audience: SessionAudience): number => AUDIENCE_RANK[audience];

/** Role → audience rank of the cursor/ACL world (viewer/reviewer = members). */
export function audienceOfRole(role: string): SessionAudience {
  if (role === 'owner') return 'owner';
  if (role === 'editor') return 'editors';
  return 'members';
}

/**
 * The single membership → reading-position derivation. `memberships` are the
 * session's rows; a non-member gets null (no reading position at all).
 */
export function readingPositionOf(
  session: SessionRecord,
  memberships: readonly SessionMembershipRecord[],
  principalType: SessionActorRef['type'],
  principalId: string
): ReadingPosition | null {
  const role = effectiveRole(memberships, principalType, principalId);
  if (!role) return null;
  const membership = memberships.find(
    (row) =>
      row.principalType === principalType &&
      row.principalId === principalId &&
      row.status === 'active'
  );
  return activeReadingPosition(role, membership, session.nextInputSeq);
}

export function activeReadingPosition(
  role: string,
  membership: Pick<SessionMembershipRecord, 'historyGrant' | 'historyFromInputSeq'> | undefined,
  nextInputSeq: number
): ReadingPosition {
  const historyFromInputSeq = membership?.historyGrant
    ? 0
    : (membership?.historyFromInputSeq ?? nextInputSeq);
  return { audience: audienceOfRole(role), historyFromInputSeq };
}

/**
 * May a reader at `position` see one piece of content? `contentAudience` is
 * the strictest audience the content was addressed to; `inputSeq` is the
 * deriving input's seq for input-derived facts (null = not input-derived).
 */
export function contentVisible(
  position: ReadingPosition,
  contentAudience: SessionAudience,
  inputSeq: number | null
): boolean {
  if (AUDIENCE_RANK[contentAudience] > AUDIENCE_RANK[position.audience]) return false;
  if (position.historyFromInputSeq <= 0) return true;
  // A derived item without provenance must not turn a restricted invitation
  // into a full-history grant. Producers carry the earliest source input.
  return inputSeq !== null && inputSeq >= position.historyFromInputSeq;
}

/** Shared by durable events, items, context and resource projections. */
export function contentSourceInputSeq(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object') return null;
  const value = payload as { sourceInputSeq?: unknown; inputSeq?: unknown };
  const seq = value.sourceInputSeq ?? value.inputSeq;
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

/**
 * The model-context gate: to derive output addressed to `outputAudience`, a
 * context may only contain content this predicate accepts. Callers filter
 * BEFORE assembly — the check is structural, not advisory.
 */
export function derivationSourceAllowed(
  position: ReadingPosition,
  outputAudience: SessionAudience,
  sourceAudience: SessionAudience,
  sourceInputSeq: number | null
): boolean {
  if (AUDIENCE_RANK[outputAudience] < AUDIENCE_RANK[sourceAudience]) return false;
  return contentVisible(position, sourceAudience, sourceInputSeq);
}

/** Strictest audience of a set — summaries/exports inherit restrictions. */
export function inheritAudience(sources: readonly SessionAudience[]): SessionAudience {
  return sources.reduce<SessionAudience>(
    (strictest, current) =>
      AUDIENCE_RANK[current] > AUDIENCE_RANK[strictest] ? current : strictest,
    'members'
  );
}

/**
 * Combined reading position of several sources: the strictest audience AND
 * the highest history floor. A summary over restricted inputs carries the
 * restriction of its most restricted source — mixing private content into a
 * shared summary is impossible by construction.
 */
export function inheritPosition(
  sources: readonly { audience: SessionAudience; historyFromInputSeq: number | null }[]
): ReadingPosition {
  let audience: SessionAudience = 'members';
  let floor = 0;
  for (const source of sources) {
    if (AUDIENCE_RANK[source.audience] > AUDIENCE_RANK[audience]) audience = source.audience;
    const boundary = source.historyFromInputSeq ?? Number.POSITIVE_INFINITY;
    if (boundary > floor && Number.isFinite(boundary)) floor = boundary;
  }
  return { audience, historyFromInputSeq: floor };
}

/** Store-backed resolution for one principal. */
export class SessionPolicy {
  private readonly store: SessionStore;

  constructor(options: { store: SessionStore }) {
    this.store = options.store;
  }

  async readingPosition(
    scope: SessionTenantScope,
    sessionId: string,
    principal: { type: SessionActorRef['type']; id: string }
  ): Promise<{ session: SessionRecord; position: ReadingPosition } | null> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session || session.lifecycle === 'tombstoned') return null;
    const memberships = await this.store.listMemberships(scope, sessionId);
    const position = readingPositionOf(session, memberships, principal.type, principal.id);
    return position === null ? null : { session, position };
  }
}

/** PostgreSQL counterpart of contentVisible/readingPositionOf for authorized
 * projections that must filter BEFORE count and pagination. Arguments are
 * trusted SQL expressions supplied by application code, never request input. */
export function sessionItemVisibleSql(item: string, user: string): string {
  const seq = `COALESCE(${item}.payload->'sourceInputSeq',${item}.payload->'inputSeq')`;
  return `EXISTS(SELECT 1 FROM session_memberships hm
    JOIN sessions hs ON hs.id=hm.session_id AND hs.tenant_id=hm.tenant_id
    JOIN identity_users hu ON hu.id=hm.principal_id AND hu.tenant_id=hm.tenant_id AND hu.status='active'
    JOIN identity_tenants ht ON ht.id=hu.tenant_id AND ht.status='active'
    WHERE hm.session_id=${item}.session_id AND hm.principal_type='human'
      AND hm.principal_id=${user} AND hm.status='active' AND hs.lifecycle<>'tombstoned'
      AND (${item}.audience='members' OR (${item}.audience='editors' AND hm.role IN ('owner','editor'))
        OR (${item}.audience='owner' AND hm.role='owner'))
      AND (hm.history_grant OR CASE WHEN jsonb_typeof(${seq})='number'
        THEN (${seq})::text::numeric >= COALESCE(hm.history_from_input_seq,hs.next_input_seq)
        ELSE false END))`;
}
