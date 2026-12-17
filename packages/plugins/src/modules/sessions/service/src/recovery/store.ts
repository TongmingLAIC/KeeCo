import type { EngineValue, StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { SessionError } from '../domain.js';
import {
  assertRecoveryVersion,
  planConversationRecovery,
  recoveryCommandKey,
  recoveryDedupeKey,
  type ConversationRecovery,
  type RecoverConversationCommand,
  type RecoveryReceipt
} from './model.js';

const num = (value: EngineValue | undefined): number => Number(value ?? 0);
const text = (value: EngineValue | undefined): string => String(value ?? '');
const json = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined || value === '' ? null : JSON.parse(String(value));

const BUSY_INPUT = `status IN ('accepted','queued','attached','blocked','steer_pending')`;

async function busyPredicates(engine: StorageEngine): Promise<string[]> {
  const present = async (table: string) => (await engine.describe(table)).length > 0;
  // A domain whose table is absent has no live work here; the input queue is
  // still checked, and without a run ledger a received input counts as live.
  const predicates = (await present('agent_runs'))
    ? [
        `EXISTS (SELECT 1 FROM agent_runs WHERE session_id=? AND tenant_id=?
           AND status IN ('pending','running','canceling'))`,
        `EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=? AND i.tenant_id=? AND (
           i.${BUSY_INPUT} OR
           (i.status IN ('runtime_received','applied') AND NOT EXISTS (SELECT 1 FROM agent_runs r
             WHERE r.id=COALESCE(i.claimed_by_run,i.target_run_id) AND r.session_id=i.session_id
               AND r.status IN ('succeeded','failed','canceled')))))`
      ]
    : [
        `EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=? AND i.tenant_id=? AND (
           i.${BUSY_INPUT} OR i.status IN ('runtime_received','applied')))`
      ];
  predicates.push(
    `EXISTS (SELECT 1 FROM session_goals WHERE session_id=? AND tenant_id=?
       AND status IN ('active','paused'))`
  );
  if (await present('session_delegations'))
    predicates.push(
      `EXISTS (SELECT 1 FROM session_delegations WHERE session_id=? AND tenant_id=?
         AND state NOT IN ('settled','failed','canceled'))`
    );
  if (await present('session_questions'))
    predicates.push(
      `EXISTS (SELECT 1 FROM session_questions WHERE session_id=? AND tenant_id=?
         AND (status='asked' OR answer_effects_pending))`
    );
  return predicates;
}

async function recoverLocked(
  tx: StorageTransaction,
  busy: readonly string[],
  command: RecoverConversationCommand
): Promise<RecoveryReceipt> {
  const args = [command.sessionId, command.tenantId];
  const row = (
    await tx.query(
      `UPDATE sessions SET revision=revision WHERE id=? AND tenant_id=?
       RETURNING lifecycle,revision,control_revision,policy_revision,next_event_seq,next_input_seq`,
      args
    )
  ).rows[0];
  if (!row) throw new SessionError('session_not_found', '会话不存在。');
  const member = (
    await tx.query(
      `SELECT role,history_grant,history_from_input_seq FROM session_memberships
        WHERE session_id=? AND tenant_id=? AND principal_type='human' AND principal_id=?
          AND status='active'`,
      [...args, command.actorId]
    )
  ).rows[0];
  if (
    text(member?.['role']) !== 'owner' ||
    num(member?.['history_grant']) !== 1 ||
    num(member?.['history_from_input_seq']) > 1
  )
    throw new SessionError('permission_denied', '只有拥有完整历史权限的会话所有者可以回到检查点。');

  const saved = (
    await tx.query(
      `SELECT CAST(payload AS TEXT) AS payload FROM session_events WHERE session_id=?
        AND type='session.conversation_restored' ORDER BY seq DESC LIMIT 1`,
      [command.sessionId]
    )
  ).rows[0];
  const recovery = ((json(saved?.['payload']) as { recovery?: ConversationRecovery } | null)
    ?.recovery ?? { version: 1, ranges: [] }) as ConversationRecovery;
  // A stored receipt replays whatever id it was written with.
  if (recovery.latest?.commandKey === recoveryCommandKey(command)) {
    if (num(row['next_input_seq']) - 1 !== recovery.latest.throughInputSeq)
      throw new SessionError('revision_conflict', '检查点之后已有新输入，请刷新查看当前对话。');
    return recovery.latest;
  }

  const session = {
    lifecycle: text(row['lifecycle']) as 'open' | 'archived' | 'tombstoned',
    revision: num(row['revision']),
    controlRevision: num(row['control_revision']),
    policyRevision: num(row['policy_revision']),
    nextEventSeq: num(row['next_event_seq']),
    nextInputSeq: num(row['next_input_seq']),
    conversationRecovery: recovery
  };
  assertRecoveryVersion(session, command);

  if (
    (
      await tx.query(
        `SELECT 1 AS busy WHERE ${busy.join(' OR ')}`,
        busy.flatMap(() => args)
      )
    ).rows.length
  )
    throw new SessionError(
      'recovery_busy',
      '请先停止正在执行的任务，并处理排队输入、待回应问题或长期目标，再回到检查点。'
    );

  const input = (
    await tx.query(
      `SELECT i.actor_type,i.kind,CAST(i.content AS TEXT) AS content,
          CAST(i.attachment_version_ids AS TEXT) AS attachment_version_ids,
          CAST(i.authority_ceiling AS TEXT) AS authority_ceiling,
          (SELECT min(e.seq) FROM session_events e WHERE e.session_id=i.session_id
            AND e.item_id='input:' || i.id AND e.type IN ('input.accepted','input.queued')) AS first_seq
        FROM session_inputs i WHERE i.session_id=? AND i.tenant_id=? AND i.input_seq=?`,
      [...args, command.inputSeq]
    )
  ).rows[0];
  if (
    !input ||
    input['first_seq'] === null ||
    text(input['actor_type']) !== 'human' ||
    !['advance', 'queue'].includes(text(input['kind']))
  )
    throw new SessionError('invalid_request', '只能回到已提交的普通消息检查点。');
  const attachments = json(input['attachment_version_ids']);
  const next = planConversationRecovery(
    session,
    command,
    {
      content: json(input['content']),
      attachmentVersionIds: Array.isArray(attachments) ? (attachments as string[]) : [],
      authorityCeiling: json(input['authority_ceiling'])
    },
    num(input['first_seq'])
  );
  const receipt = next.latest!;
  const now = await tx.now();
  await tx.transaction([
    {
      sql: `UPDATE sessions SET
          revision=revision+1,control_revision=control_revision+1,policy_revision=policy_revision+1,
          stop_epoch=stop_epoch+1,main_run_id=NULL,dispatch_paused=?,next_event_seq=next_event_seq+1,
          updated_at=?
        WHERE id=? AND tenant_id=? AND next_event_seq=?`,
      params: [0, now, ...args, session.nextEventSeq],
      expectRows: 1
    },
    {
      sql: `INSERT INTO session_events
          (session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,actor_type,
           actor_id,type,audience,payload,occurred_at)
        VALUES (?,?,?,1,'session-recovery',?,?,'human',?,'session.conversation_restored','owner',?,?)`,
      params: [
        command.sessionId,
        session.nextEventSeq,
        receipt.id,
        receipt.id,
        recoveryDedupeKey(command),
        command.actorId,
        JSON.stringify({
          recoveryId: receipt.id,
          inputSeq: command.inputSeq,
          mode: 'conversation-only',
          recovery: next
        }),
        now
      ]
    }
  ]);
  return receipt;
}

/**
 * Restores the conversation to before `command.inputSeq` in one transaction
 * that holds the session row: the revision, control, policy and stop-epoch
 * bump commits together with the `session.conversation_restored` event. It
 * changes no files and undoes no tool effects. The session key is the one the
 * session and admission stores serialize on.
 */
export async function recoverConversation(
  engine: StorageEngine,
  command: RecoverConversationCommand
): Promise<RecoveryReceipt> {
  return engine.coordinate(`session:${command.tenantId}:${command.sessionId}`, async () => {
    const busy = await busyPredicates(engine);
    return engine.transact((tx) => recoverLocked(tx, busy, command));
  });
}
