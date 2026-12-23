import type { MemorySessionCore } from '../memory.js';
import type { SessionInputRecord } from '../admission.js';
import { SessionError } from '../domain.js';
import {
  assertRecoveryVersion,
  planConversationRecovery,
  recoveryCommandKey,
  recoveryDedupeKey,
  type RecoverConversationCommand,
  type RecoveryReceipt
} from './model.js';

export function recoverConversationMemory(
  core: MemorySessionCore,
  inputs: Map<string, SessionInputRecord[]>,
  command: RecoverConversationCommand
): Promise<RecoveryReceipt> {
  return core.lock(command.sessionId, async () => {
    const session = core.sessions.get(command.sessionId);
    if (!session || session.tenantId !== command.tenantId)
      throw new SessionError('session_not_found', '会话不存在。');
    const member = core.memberships.get(`${session.id}|human|${command.actorId}`);
    if (
      member?.status !== 'active' ||
      member.role !== 'owner' ||
      !member.historyGrant ||
      (member.historyFromInputSeq ?? 0) > 1
    )
      throw new SessionError(
        'permission_denied',
        '只有拥有完整历史权限的会话所有者可以回到检查点。'
      );
    const latest = session.conversationRecovery?.latest;
    if (latest?.commandKey === recoveryCommandKey(command)) {
      if (session.nextInputSeq - 1 !== latest.throughInputSeq)
        throw new SessionError('revision_conflict', '检查点之后已有新输入，请刷新查看当前对话。');
      return structuredClone(latest);
    }
    assertRecoveryVersion(session, command);
    const all = inputs.get(session.id) ?? [];
    const unsettledInput = all.some((input) => {
      if (['accepted', 'queued', 'attached', 'blocked', 'steer_pending'].includes(input.status))
        return true;
      if (!['runtime_received', 'applied'].includes(input.status)) return false;
      const claim = input.claim as { claimedByRun?: string } | null;
      return !['succeeded', 'failed', 'canceled'].includes(
        core.runs.statusOf(claim?.claimedByRun ?? input.targetRunId ?? '') ?? ''
      );
    });
    if (
      core.runs.liveRunIds(session.id).length ||
      unsettledInput ||
      [...core.goals.values()].some(
        (g) => g.sessionId === session.id && ['active', 'paused'].includes(g.status)
      ) ||
      [...core.delegations.values()].some(
        (d) => d.sessionId === session.id && !['settled', 'failed', 'canceled'].includes(d.state)
      ) ||
      [...core.questions.values()].some(
        (q) => q.sessionId === session.id && (q.status === 'asked' || q.answerEffectsPending)
      )
    )
      throw new SessionError(
        'recovery_busy',
        '请先停止正在执行的任务，并处理排队输入、待回应问题或长期目标，再回到检查点。'
      );
    const input = all.find((i) => i.inputSeq === command.inputSeq);
    const events = core.events.get(session.id) ?? [];
    const first = events.find(
      (e) =>
        e.itemId === `input:${input?.id}` && ['input.accepted', 'input.queued'].includes(e.type)
    );
    if (
      !input ||
      !first ||
      input.actorType !== 'human' ||
      !['advance', 'queue'].includes(input.kind)
    )
      throw new SessionError('invalid_request', '只能回到已提交的普通消息检查点。');
    const next = planConversationRecovery(session, command, input, first.seq);
    const receipt = next.latest!;
    session.conversationRecovery = next;
    session.revision++;
    session.controlRevision++;
    session.policyRevision++;
    session.stopEpoch++;
    session.mainRunId = null;
    session.dispatchPaused = false;
    session.updatedAt = new Date();
    events.push({
      sessionId: session.id,
      seq: session.nextEventSeq++,
      eventId: receipt.id,
      schemaVersion: 1,
      source: { kind: 'session-recovery', id: receipt.id, eventId: recoveryDedupeKey(command) },
      actor: { type: 'human', id: command.actorId },
      type: 'session.conversation_restored',
      audience: 'owner',
      payload: {
        recoveryId: receipt.id,
        inputSeq: command.inputSeq,
        mode: 'conversation-only',
        recovery: structuredClone(next)
      },
      occurredAt: new Date()
    });
    core.events.set(session.id, events);
    return structuredClone(receipt);
  });
}
