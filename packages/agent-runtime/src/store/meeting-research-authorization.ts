import {
  meetingResearchBasisSchema,
  meetingResearchCurrent,
  type SessionMeeting
} from '@keeco/contracts';

/**
 * The id space of `session_meetings.owner_id` on a host: accounts on the Web
 * host, local owners on a personal host. The host states it; it is never
 * inferred from the stored row.
 */
export type MeetingSubjectSpace = 'account' | 'owner';

/**
 * The meeting owner stores the source fence; execution only checks its current
 * facts. A basis is accepted only in the host's id space: an owner host also
 * accepts the account a meeting was rekeyed from, and a subject that cannot be
 * resolved is refused.
 */
export async function authorizeMeetingResearch(
  query: (sql: string, values: (string | number)[]) => Promise<Record<string, unknown>[]>,
  subjects: MeetingSubjectSpace,
  sessionId: string,
  inputSeq: number,
  taskMode: string | undefined
): Promise<boolean> {
  const input = (
    await query(
      `SELECT actor_type,actor_id,CAST(authority_ceiling -> 'meetingResearch' AS text) AS research_stamp
       FROM session_inputs WHERE session_id=? AND input_seq=?`,
      [sessionId, inputSeq]
    )
  )[0];
  if (!input) return true; // Ordinary Session authorization handles missing input evidence.
  const lane = input['actor_type'] === 'service' && input['actor_id'] === 'meeting-research';
  const stamp = input['research_stamp'];
  if (!lane) return stamp == null;
  if (typeof stamp !== 'string' || taskMode !== 'ask') return false;
  const basis = meetingResearchBasisSchema.safeParse(JSON.parse(stamp));
  if (!basis.success) return false;
  const row = (await query('SELECT * FROM session_meetings WHERE session_id=?', [sessionId]))[0];
  if (!row) return false;
  const meeting = (
    typeof row['body'] === 'string' ? JSON.parse(row['body']) : row['body']
  ) as SessionMeeting;
  const count = (
    await query('SELECT count(*) AS source_count FROM session_meeting_sources WHERE session_id=?', [
      sessionId
    ])
  )[0];
  const stored = row['owner_id'];
  if (typeof stored !== 'string') return false;
  let subject: unknown;
  if ('ownerId' in basis.data) subject = subjects === 'owner' ? stored : undefined;
  else if (subjects === 'account') subject = stored;
  else {
    // Local migration rekeys the meeting. The accepted input keeps its original scope.
    const mapped = await query(
      'SELECT account_id FROM host_owner_legacy_accounts WHERE owner_id=? AND account_id=?',
      [stored, basis.data.accountId]
    );
    subject = mapped[0]?.['account_id'];
  }
  return (
    typeof subject === 'string' &&
    meetingResearchCurrent(basis.data, subject, meeting, Number(count?.['source_count'] ?? 0))
  );
}
