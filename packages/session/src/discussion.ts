export {
  discussionTargetQuery,
  visibleDiscussionNotesSql
} from '@keeco/storage/session-discussion';
import type { DiscussionOrigin } from './admission.js';

/** Raw input reads observe the same earliest source as the semantic item and event tail. */
export function discussionHistoryFence(parameter: string) {
  return `AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=session_inputs.session_id
    AND e.source_kind='session' AND e.source_id=session_inputs.session_id
    AND e.source_event_id='input:' || session_inputs.id || ':accepted' AND e.type='input.accepted'
    AND e.payload->'discussionRelation'->>'inputId' IS NOT NULL
    AND CAST(e.payload->>'sourceInputSeq' AS BIGINT)<${parameter})`;
}

export function discussionOrigin(row?: Record<string, unknown>): DiscussionOrigin | undefined {
  if (typeof row?.root_id !== 'string' || !Number.isSafeInteger(Number(row.source_seq))) return;
  return { rootInputId: row.root_id, sourceInputSeq: Number(row.source_seq) };
}
