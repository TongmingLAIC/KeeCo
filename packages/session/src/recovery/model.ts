import { requireDefaultSessionsHash } from '../platform-hash.js';
import { newEntityId } from '@keeco/ids';
import { SessionError, type SessionRecord } from '../domain.js';

type RecoverySession = Pick<
  SessionRecord,
  | 'lifecycle'
  | 'revision'
  | 'controlRevision'
  | 'policyRevision'
  | 'nextEventSeq'
  | 'nextInputSeq'
  | 'conversationRecovery'
>;

export interface RecoveryRange {
  fromInputSeq: number;
  throughInputSeq: number;
  afterEventSeq: number;
  throughEventSeq: number;
}
export interface RecoveryDraft {
  text: string;
  attachmentVersionIds: string[];
  runtimeMode: { id: string; revision: string } | null;
}
export interface RecoveryReceipt {
  id: string;
  actorId: string;
  commandKey: string;
  inputSeq: number;
  throughInputSeq: number;
  draft: RecoveryDraft;
}
export interface ConversationRecovery {
  version: 1;
  ranges: RecoveryRange[];
  latest?: RecoveryReceipt;
}
export interface RecoverConversationCommand {
  tenantId: string;
  sessionId: string;
  actorId: string;
  inputSeq: number;
  expectedRevision: number;
  expectedControlRevision: number;
  expectedPolicyRevision: number;
  expectedEventHead: number;
}
export const recoveryCommandKey = (command: RecoverConversationCommand): string =>
  requireDefaultSessionsHash().sha256Hex(
    JSON.stringify([
      command.actorId,
      command.inputSeq,
      command.expectedRevision,
      command.expectedControlRevision,
      command.expectedPolicyRevision,
      command.expectedEventHead
    ])
  );

/**
 * The recovery event's source key: one command applies at most once per
 * session, which the event's unique source key enforces on every engine.
 */
export function recoveryDedupeKey(command: RecoverConversationCommand): string {
  return `recovery:${command.tenantId}:${command.sessionId}:${recoveryCommandKey(command)}`;
}

export function inputInRecovery(recovery: ConversationRecovery | undefined, seq: number): boolean {
  return (
    recovery?.ranges.some((range) => seq >= range.fromInputSeq && seq <= range.throughInputSeq) ??
    false
  );
}

/** Used by the memory reader and mirrored by both SQL stores before pagination. */
export function itemInRecovery(
  recovery: ConversationRecovery | undefined,
  payload: unknown,
  throughSeq: number
): boolean {
  const p = (payload ?? {}) as Record<string, unknown>;
  const first = Number(p.firstSeq ?? throughSeq);
  // sourceInputSeq is the history visibility floor. Use it as a legacy
  // fallback only when the item has no explicit input or answering turn.
  const turns = [p.inputSeq, p.answeringInputSeq].filter((seq) => typeof seq === 'number');
  if (!turns.length && typeof p.sourceInputSeq === 'number') turns.push(p.sourceInputSeq);
  return (
    recovery?.ranges.some(
      (range) =>
        (first > range.afterEventSeq && first <= range.throughEventSeq) ||
        turns.some((seq) => seq >= range.fromInputSeq && seq <= range.throughInputSeq)
    ) ?? false
  );
}

export function assertRecoveryVersion(
  session: RecoverySession,
  command: RecoverConversationCommand
): void {
  if (session.lifecycle !== 'open')
    throw new SessionError('session_not_writable', '归档会话不能回到检查点。');
  if (
    session.revision !== command.expectedRevision ||
    session.controlRevision !== command.expectedControlRevision ||
    session.policyRevision !== command.expectedPolicyRevision ||
    Math.max(0, session.nextEventSeq - 1) !== command.expectedEventHead
  )
    throw new SessionError('revision_conflict', '会话已变化，请刷新后重新选择检查点。');
}
export function planConversationRecovery(
  session: RecoverySession,
  command: RecoverConversationCommand,
  input: {
    content: unknown;
    attachmentVersionIds: string[];
    authorityCeiling: unknown;
  },
  firstSeq: number
): ConversationRecovery {
  if (inputInRecovery(session.conversationRecovery, command.inputSeq))
    throw new SessionError('invalid_request', '这条消息已不在当前对话中。');
  const content = input.content as { text?: unknown } | null;
  const text = typeof input.content === 'string' ? input.content : content?.text;
  if (typeof text !== 'string' || !text.trim())
    throw new SessionError('invalid_request', '此输入不能恢复为消息草稿。');
  const ceiling = input.authorityCeiling as {
    runtimeMode?: { id?: unknown; revision?: unknown };
  } | null;
  const mode = ceiling?.runtimeMode;
  const runtimeMode =
    typeof mode?.id === 'string' && typeof mode.revision === 'string'
      ? { id: mode.id, revision: mode.revision }
      : null;
  return {
    version: 1,
    ranges: [
      ...(session.conversationRecovery?.ranges ?? []),
      {
        fromInputSeq: command.inputSeq,
        throughInputSeq: session.nextInputSeq - 1,
        afterEventSeq: firstSeq - 1,
        throughEventSeq: command.expectedEventHead
      }
    ],
    latest: {
      id: newEntityId(),
      actorId: command.actorId,
      commandKey: recoveryCommandKey(command),
      inputSeq: command.inputSeq,
      throughInputSeq: session.nextInputSeq - 1,
      draft: { text, attachmentVersionIds: input.attachmentVersionIds, runtimeMode }
    }
  };
}

/** SQL mirrors itemInRecovery. Payload numbers are compared as JSON numbers, not untrusted casts. */
export const RECOVERY_ITEM_SQL = `NOT EXISTS (
  SELECT 1 FROM jsonb_array_elements(COALESCE((SELECT e.payload->'recovery'->'ranges'
    FROM session_events e WHERE e.session_id=session_items.session_id AND e.type='session.conversation_restored'
    ORDER BY e.seq DESC LIMIT 1), '[]'::jsonb)) recovery_range
  WHERE (
    (to_jsonb(COALESCE((session_items.payload->>'firstSeq')::bigint, session_items.through_seq)) > recovery_range->'afterEventSeq'
      AND to_jsonb(COALESCE((session_items.payload->>'firstSeq')::bigint, session_items.through_seq)) <= recovery_range->'throughEventSeq')
    OR EXISTS (SELECT 1 FROM (VALUES (session_items.payload->'inputSeq'),
      (session_items.payload->'answeringInputSeq'),
      (CASE WHEN jsonb_typeof(session_items.payload->'inputSeq') IS DISTINCT FROM 'number'
             AND jsonb_typeof(session_items.payload->'answeringInputSeq') IS DISTINCT FROM 'number'
        THEN session_items.payload->'sourceInputSeq' END)) AS seq(value)
      WHERE jsonb_typeof(seq.value)='number' AND seq.value >= recovery_range->'fromInputSeq' AND seq.value <= recovery_range->'throughInputSeq')
  ))`;
