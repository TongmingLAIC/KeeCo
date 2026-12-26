import { decisionScope } from './decision-principal.js';
import {
  toolApproval,
  toolCancellation,
  type ToolCancellationPolicy
} from '@keeco/plugins/composition/tool-approval';
import { toolReviewApprovalPrefix, type NativeToolPreparationReference } from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import {
  reviewToolExecution,
  sealModelDispatchInput,
  type BridgedToolApprovalRecord,
  type CallCorrelationRecord,
  type RunToolApprovalPort,
  type RunLedgerPort,
  type RunInputRecord,
  type SessionOwnershipRecord
} from '@keeco/harness';
import type { Agent } from '@keeco/harness/runtime/agent';
import {
  validateJsonSchemaValue,
  toolInputChanged,
  type ApprovalOutcome,
  type ApprovalService,
  type PreToolDecision
} from '@keeco/harness/runtime/tools';
import {
  applicationDeclarationOf,
  rememberApplicationDeclaration
} from '../application-permission-port.js';
import type { RunToolApprovalPolicy } from './approval-core.js';

export interface BridgeApprovals {
  readonly port: RunToolApprovalPort;
  readonly policy?: RunToolApprovalPolicy;
  /**
   * The durable approval upper bound for one ask (default 10 minutes): the
   * row's expires_at, evaluated against the database clock — it survives
   * holder restarts, unlike any in-process timer.
   */
  readonly timeoutMs?: number;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000;

/** A live view of the original claim. A later holder cannot authorize this call. */
interface ApprovalHold {
  readonly decisionPrincipal?: import('@keeco/agent-runtime').ExecutionPrincipal;
  readonly ownership: Pick<
    SessionOwnershipRecord,
    'runId' | 'tenantId' | 'runtimeSessionId' | 'writerFence'
  >;
  readonly abort: Pick<AbortController, 'signal'>;
  readonly lost: { readonly reason: string } | null;
  readonly cancelled?: boolean;
  readonly disposing?: boolean;
  readonly resumableApprovals?: Set<string>;
  readonly singleApprovalCapability?: string;
  readonly steerChanged?: AbortController;
  readonly steerPending?: boolean;
  readonly executionSeal?: Pick<NativeToolPreparationReference, 'generation' | 'bindingDigest'>;
  readonly toolRecovery?:
    { readonly call?: Pick<CallCorrelationRecord, 'callId' | 'receipt'> } | undefined;
}

export function toolProposalSeq(agent: Agent, rootCallId: string) {
  return agent.session
    .workingEvents()
    .findLast(
      (event) =>
        event.type === 'assistant/message' &&
        event.data.message.content.some(
          (block) => block.type === 'tool-call' && block.id === rootCallId
        )
    )?.seq;
}

export function hasLaterSteer(inputs: readonly RunInputRecord[], seq: number) {
  return inputs.some(
    (row) =>
      row.deliveryBoundary === 'tool' &&
      (row.sessionEventSeq === undefined || row.sessionEventSeq > seq)
  );
}

export class BridgeApprovalService implements ApprovalService {
  private readonly pendingDelegations = new Map<string, Promise<ApprovalOutcome>>();

  private readonly releasedCards = new WeakMap<ApprovalHold, Map<string, number>>();

  constructor(
    private readonly holds: Pick<ReadonlyMap<string, ApprovalHold>, 'get'>,
    private readonly approvals: BridgeApprovals,
    private readonly ledger?: Pick<RunLedgerPort, 'loadRunInputs' | 'prepareOperation'>
  ) {}

  async check(
    exec: Parameters<NonNullable<ApprovalService['check']>>[0],
    facts: Parameters<NonNullable<ApprovalService['check']>>[1],
    mandatoryReason?: string
  ): Promise<PreToolDecision> {
    const hold = exec.agent ? this.holds.get(String(exec.agent.id)) : undefined;
    if (!hold || hold.lost) return { kind: 'deny', reason: 'approval_run_context_required' };
    if (!facts) return { kind: 'deny', reason: 'native_tool_pin_required' };
    // Recovery consumes a proven receipt; the around-dispatch boundary uses
    // replayOnly and cannot execute a body on this path.
    const recovered = hold.toolRecovery?.call;
    if (recovered?.callId === `tool:${exec.callId}` && recovered.receipt) return { kind: 'allow' };
    if (!this.approvals.policy) return { kind: 'deny', reason: 'approval_policy_unavailable' };
    const proposal =
      this.ledger && exec.agent && exec.name !== 'agent.finish'
        ? toolProposalSeq(exec.agent, exec.rootCallId)
        : undefined;
    const changed = proposal === undefined ? undefined : hold.steerChanged?.signal;
    if (changed && hold.steerPending) return toolInputChanged();
    const args = exec.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args))
      return { kind: 'deny', reason: 'approval_arguments_invalid' };
    const policy = toolApproval(exec.name);
    if (policy) {
      const invalid = policy.validate(
        exec.name,
        args,
        validateJsonSchemaValue(facts.parameters, args, '')
      );
      if (invalid) return invalid;
    }
    const callId = String(exec.callId);
    const argumentsDigest = sha256Hex(JSON.stringify(args));
    const existingApprovals = await this.approvals.port.listApprovals(hold.ownership.runId);
    if (exec.signal.aborted || hold.abort.signal.aborted || hold.lost) return { kind: 'cancel' };
    const existingApproval = existingApprovals.find((record) => record.callId === callId);
    const existingDecision =
      existingApproval && existingApproval.status !== 'approved'
        ? existingApprovalDecision(exec.name, argumentsDigest, existingApproval)
        : undefined;
    if (existingDecision) return existingDecision;
    const operation =
      (facts.businessOperation || (facts.sideEffect === 'external-unknown' && !facts.effects)) &&
      facts.executionPin &&
      this.ledger?.prepareOperation
        ? await this.ledger.prepareOperation({
            ownership: hold.ownership,
            callId: 'tool:' + exec.callId,
            tool: exec.name,
            ...facts.executionPin,
            arguments: args as Record<string, unknown>,
            ...(facts.businessOperation ? { declaration: facts.businessOperation } : {})
          })
        : undefined;
    const preventRepeat = policy?.preventRepeat(exec.name);
    const cancellation = toolCancellation(exec.name, facts.executionPin?.capability);
    if ((preventRepeat || cancellation) && exec.agent) {
      const prior = matchingOutcomeSinceUserInput(
        exec.agent,
        exec.name,
        exec.callId,
        args,
        cancellation ?? 'succeeded'
      );
      if (prior === 'match' || (!cancellation && prior === 'unreadable')) {
        if (!existingApprovals.some((record) => record.callId === String(exec.callId))) {
          if (cancellation) return cancellation.deny();
          if (preventRepeat) return preventRepeat(prior);
        }
      }
    }
    const preparation = hold.executionSeal
      ? {
          kind: 'native-tool-preparation' as const,
          runId: hold.ownership.runId,
          runtimeSessionId: hold.ownership.runtimeSessionId,
          writerFence: hold.ownership.writerFence,
          callId: `tool:${exec.callId}`,
          ...hold.executionSeal
        }
      : undefined;
    const signal = AbortSignal.any([exec.signal, hold.abort.signal]);
    const policyInput: Parameters<RunToolApprovalPolicy>[0] = {
      ...(preparation ? { preparation } : {}),
      mandatoryReason: operation?.confirmNew
        ? '同一对象已有生效记录，本次操作或内容不同。再次提交可能重复，请确认这是新的操作。'
        : mandatoryReason,
      runId: hold.ownership.runId,
      tenantId: hold.ownership.tenantId,
      callId: String(exec.callId),
      toolName: exec.name,
      toolArguments: args as Record<string, unknown>,
      toolSchema: facts.parameters,
      ...(facts.executionPin?.operation !== undefined
        ? { toolOperation: facts.executionPin.operation }
        : {}),
      ...(facts.executionPin ? { capabilityId: facts.executionPin.capability } : {}),
      arguments: {
        ...args,
        ...(facts.executionPin?.operation !== undefined
          ? { operation: facts.executionPin.operation }
          : {})
      },
      sideEffect: facts.sideEffect,
      signal
    };
    const agent = exec.agent;
    if (agent?.ctx.get('decision')) {
      policyInput.review = async ({ facts: evidence, authorityDigest, approvalRevision }) => {
        const obsolete = { choice: 'deny' as const, reason: toolInputChanged().reason };
        const inputs = await this.ledger?.loadRunInputs(hold.ownership.runId);
        if (
          changed?.aborted ||
          (inputs && proposal !== undefined && hasLaterSteer(inputs, proposal))
        )
          return obsolete;
        const reviewed = await reviewToolExecution(
          agent,
          {
            callId: String(exec.callId),
            authorityDigest,
            approvalRevision,
            facts: evidence,
            ...(inputs ? { userInputs: inputs.filter((row) => row.role === 'user') } : {})
          },
          changed ? AbortSignal.any([signal, changed]) : signal,
          decisionScope(hold.decisionPrincipal)
        ).catch((error) => {
          if (changed?.aborted && !signal.aborted) return obsolete;
          throw error;
        });
        signal.throwIfAborted();
        if (changed?.aborted) return obsolete;
        if (hold.lost) return { choice: 'deny', reason: '执行权已失效。' };
        if (reviewed.choice !== 'allow' || !reviewed.decisionId) return reviewed;
        const argumentsJson = JSON.stringify(args);
        const saved = await this.approvals.port.recordPendingApproval({
          runId: hold.ownership.runId,
          runtimeSessionId: hold.ownership.runtimeSessionId,
          callId: String(exec.callId),
          toolName: exec.name,
          argumentsDigest: sha256Hex(argumentsJson),
          argumentsJson,
          reason: 'operation-confirmation',
          explanation: reviewed.reason,
          policyRevision: approvalRevision,
          reviewedDecision: { id: reviewed.decisionId, authorityDigest },
          writerFence: hold.ownership.writerFence,
          expiresAt: new Date(Date.now() + DEFAULT_APPROVAL_TIMEOUT_MS)
        });
        signal.throwIfAborted();
        if (saved.outcome === 'refused' || saved.record.status === 'rejected')
          return { choice: 'deny', reason: '本次调用的确认记录已拒绝或不再匹配。' };
        if (
          saved.record.status !== 'approved' ||
          (saved.record.decidedBy?.startsWith('policy:') &&
            saved.record.decidedBy !==
              toolReviewApprovalPrefix(approvalRevision, authorityDigest) + reviewed.decisionId)
        )
          return { choice: 'ask', reason: '执行策略已变化，请确认本次操作。' };
        return reviewed;
      };
    }
    const decision = await this.approvals.policy(policyInput);
    if (exec.signal.aborted || hold.abort.signal.aborted || hold.lost) return { kind: 'cancel' };
    if (changed?.aborted) return toolInputChanged();
    const declaration = preparation && applicationDeclarationOf(preparation);
    if (declaration) rememberApplicationDeclaration(exec, declaration);
    if (decision.kind === 'allow' && existingApproval?.status === 'approved') {
      const approvedMismatch = existingApprovalDecision(
        exec.name,
        argumentsDigest,
        existingApproval
      );
      if (approvedMismatch) return approvedMismatch;
    }
    if (
      decision.kind === 'allow' &&
      existingApproval?.status === 'pending' &&
      (decision.approvalRevision === undefined ||
        this.releasedCards.get(hold)?.get(callId) !== decision.approvalRevision)
    ) {
      const reconciled = await this.releaseSupersededAsk(
        hold,
        exec.name,
        callId,
        argumentsDigest,
        decision.approvalRevision,
        exec.signal
      );
      if (reconciled) return reconciled;
    }
    if (operation && decision.kind === 'ask')
      return { ...decision, reason: (decision.reason ?? '') + ' · 操作 ' + operation.operationId };
    return decision;
  }

  private markCardReleased(hold: ApprovalHold, callId: string, revision: number): void {
    let released = this.releasedCards.get(hold);
    if (!released) {
      released = new Map<string, number>();
      this.releasedCards.set(hold, released);
    }
    released.set(callId, revision);
  }

  /**
   * A pending card that only a former decision raised is closed when the live policy allows
   * the same call again. Only a durable `decided` transition (or an already-approved row)
   * may proceed; a concurrent human rejection denies immediately, and an unsettled pending
   * row (e.g. a policy revision race or mandatory confirmation) remains on the ask path.
   */
  private async releaseSupersededAsk(
    hold: ApprovalHold,
    toolName: string,
    callId: string,
    requestDigest: string,
    revision: number | undefined,
    signal: AbortSignal
  ): Promise<PreToolDecision | undefined> {
    const runId = hold.ownership.runId;
    if (revision !== undefined) {
      let settled: Awaited<ReturnType<RunToolApprovalPort['decideApproval']>>;
      try {
        settled = await this.approvals.port.decideApproval({
          runId,
          callId,
          decision: 'approved',
          requestDigest,
          decidedBy: `policy:recheck:${revision}`,
          now: new Date()
        });
      } catch {
        if (signal.aborted || hold.abort.signal.aborted || hold.lost) return { kind: 'cancel' };
        return {
          kind: 'deny',
          reason: `tool "${toolName}" requires approval, but no approval channel is available`
        };
      }
      if (signal.aborted || hold.abort.signal.aborted || hold.lost) return { kind: 'cancel' };
      if (settled.outcome === 'decided') {
        this.markCardReleased(hold, callId, revision);
        return undefined;
      }
    }
    let latest: BridgedToolApprovalRecord | undefined;
    try {
      latest = (await this.approvals.port.listApprovals(runId)).find(
        (record) => record.callId === callId
      );
    } catch {
      if (signal.aborted || hold.abort.signal.aborted || hold.lost) return { kind: 'cancel' };
      return {
        kind: 'deny',
        reason: `tool "${toolName}" requires approval, but no approval channel is available`
      };
    }
    if (signal.aborted || hold.abort.signal.aborted || hold.lost) return { kind: 'cancel' };
    if (!latest) return undefined;
    if (latest.status !== 'pending') {
      const terminal = existingApprovalDecision(toolName, requestDigest, latest);
      if (terminal) return terminal;
      if (latest.status === 'approved' && revision !== undefined)
        this.markCardReleased(hold, callId, revision);
      return undefined;
    }
    if (latest.toolName !== toolName || latest.argumentsDigest !== requestDigest)
      return {
        kind: 'deny',
        reason: `tool "${toolName}" requires approval, but no approval channel is available`
      };
    return {
      kind: 'ask',
      ...(latest.explanation ? { reason: latest.explanation } : {}),
      ...(latest.approvalReason ? { approvalReason: latest.approvalReason } : {}),
      ...(revision !== undefined ? { approvalRevision: revision } : {})
    };
  }

  async request(input: Parameters<ApprovalService['request']>[0]): Promise<ApprovalOutcome> {
    const hold = this.holds.get(String(input.agent.id));
    if (input.approvalReason !== 'delegation-required' || !hold || !input.recheck)
      return this.requestOne(input);
    const key = JSON.stringify([hold.ownership.runId, input.delegationKey ?? input.toolName]);
    const previous = this.pendingDelegations.get(key);
    if (previous) {
      const signal = AbortSignal.any([input.signal, hold.abort.signal]);
      if (signal.aborted) return 'cancelled';
      let abort!: () => void;
      const cancelled = new Promise<ApprovalOutcome>((resolve) => {
        abort = () => resolve('cancelled');
        signal.addEventListener('abort', abort, { once: true });
      });
      try {
        await Promise.race([previous, cancelled]);
      } finally {
        signal.removeEventListener('abort', abort);
      }
      if (signal.aborted) return 'cancelled';
      // Waiting serializes requests. A different call's answer cannot decide this one.
      const current = await input.recheck();
      if (signal.aborted || hold.lost || this.holds.get(String(input.agent.id)) !== hold)
        return 'cancelled';
      if (current?.kind === 'allow') return 'allowed-by-policy';
      if (current?.kind !== 'ask') return 'unavailable';
      // Use the newly evaluated ask. The other call may have supplied the
      // delegation while a different confirmation is still due for this call.
      return this.request({
        agent: input.agent,
        toolName: input.toolName,
        callId: input.callId,
        arguments: input.arguments,
        signal: input.signal,
        recheck: input.recheck,
        ...(current.reason ? { reason: current.reason } : {}),
        ...(current.displayReason ? { displayReason: current.displayReason } : {}),
        ...(current.delegationKey ? { delegationKey: current.delegationKey } : {}),
        ...(current.approvalReason ? { approvalReason: current.approvalReason } : {}),
        ...(!current.requiresAuthorization &&
        current.approvalReason === 'operation-confirmation' &&
        current.approvalRevision !== undefined
          ? {
              policyRevision: current.approvalRevision,
              policySideEffect: input.policySideEffect ?? ('external-unknown' as const)
            }
          : {})
      });
    }
    const work = this.requestOne(input).finally(() => {
      if (this.pendingDelegations.get(key) === work) this.pendingDelegations.delete(key);
    });
    this.pendingDelegations.set(key, work);
    return work;
  }

  private async requestOne(
    input: Parameters<ApprovalService['request']>[0]
  ): Promise<ApprovalOutcome> {
    const hold = this.holds.get(String(input.agent.id));
    if (!hold || hold.lost) return 'unavailable';
    if (input.signal.aborted || hold.abort.signal.aborted) return 'cancelled';
    const changed = hold.steerChanged?.signal;
    if (hold.steerPending) return 'input-changed';
    if (toolApproval(input.toolName) && !approvalIdentity(input.toolName, input.arguments))
      return 'unavailable';
    // A model can issue a new call ID after a person rejected the same
    // request. Do not show the same approval again until a new
    // user message arrives. Existing call IDs still replay their own durable
    // decision, including the crash-recovery and stale-digest paths below.
    if (
      matchingOutcomeSinceUserInput(
        input.agent,
        input.toolName,
        input.callId,
        input.arguments,
        'rejected'
      )
    ) {
      const existing = await this.approvals.port.listApprovals(hold.ownership.runId);
      if (input.signal.aborted || hold.abort.signal.aborted || hold.lost) return 'cancelled';
      if (!existing.some((record) => record.callId === String(input.callId))) return 'rejected';
    }
    // One (run, call) names one ask forever: the digest is over the lossless
    // arguments snapshot the tool registry already froze, so a re-execution
    // of the same dispatch derives the same digest and resumes/replays the
    // same row, while changed arguments refuse (stale-ask guard).
    const argumentsJson = input.arguments === undefined ? null : JSON.stringify(input.arguments);
    const argumentsDigest = sha256Hex(argumentsJson ?? 'null');
    const recorded = await this.approvals.port.recordPendingApproval({
      ...(hold.singleApprovalCapability === input.toolName ? { oncePerRun: true as const } : {}),
      runId: hold.ownership.runId,
      runtimeSessionId: hold.ownership.runtimeSessionId,
      callId: input.callId,
      toolName: input.toolName,
      argumentsDigest,
      argumentsJson,
      reason: input.approvalReason ?? input.reason ?? null,
      explanation: input.reason ?? null,
      ...(input.policyRevision !== undefined
        ? { policyRevision: input.policyRevision, policySideEffect: input.policySideEffect }
        : {}),
      writerFence: hold.ownership.writerFence,
      expiresAt: new Date(Date.now() + (this.approvals.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS))
    });
    if (input.signal.aborted || hold.abort.signal.aborted || hold.lost) {
      if (
        (recorded.outcome === 'recorded' || recorded.outcome === 'resumed') &&
        !hold.cancelled &&
        (hold.lost || hold.disposing)
      )
        hold.resumableApprovals?.add(String(input.callId));
      return 'cancelled';
    }
    if (recorded.outcome === 'refused') {
      return recorded.reason === 'selection-already-used' ? 'rejected' : 'unavailable';
    }
    if (recorded.outcome === 'replay') {
      // The crash-window decision: a decided row applies verbatim to this
      // re-execution — the human verdict survives the holder that asked.
      const status = recorded.record.status;
      if (status === 'approved') {
        return recorded.record.decidedBy?.startsWith('policy:')
          ? 'allowed-by-policy'
          : 'allowed-once';
      }
      if (status === 'rejected')
        return recorded.record.decidedBy?.startsWith('policy:denied:') ? 'unavailable' : 'rejected';
      if (status === 'cancelled' && recorded.record.decidedBy === 'expired') return 'expired';
      return 'cancelled';
    }
    // recorded | resumed: the pending ask stands — wait for the decision.
    // Both the caller's turn signal and the hold's loss abort the wait: a
    // lost hold hands the ask to the next holder's re-execution (its row is
    // still decidable — that IS the continue semantic); a cancelled turn
    // settles the ask as cancelled.
    const waiting = AbortSignal.any([
      input.signal,
      hold.abort.signal,
      ...(changed ? [changed] : [])
    ]);
    let decision: Awaited<ReturnType<RunToolApprovalPort['awaitApproval']>>;
    // Re-evaluate the host authority, including delegation gaps, while waiting.
    // This also observes grants saved from another window/process. Mandatory
    // confirmations keep returning ask and can never be approved by this path.
    let refreshing = false;
    let policyRejected = false;
    const refresh = async () => {
      if (!input.recheck || refreshing || waiting.aborted) return;
      refreshing = true;
      try {
        const current = await input.recheck();
        if (current?.kind === 'deny' && !waiting.aborted) {
          const rejected = await this.approvals.port.decideApproval({
            runId: hold.ownership.runId,
            callId: input.callId,
            decision: 'rejected',
            requestDigest: argumentsDigest,
            decidedBy: 'policy:denied:' + (current.info?.code ?? 'authorization'),
            now: new Date()
          });
          policyRejected = rejected.outcome === 'decided';
        }
        if (current?.kind === 'allow' && !waiting.aborted)
          await this.approvals.port.decideApproval({
            runId: hold.ownership.runId,
            callId: input.callId,
            decision: 'approved',
            requestDigest: argumentsDigest,
            decidedBy: `policy:recheck:${current.approvalRevision ?? 0}`,
            now: new Date()
          });
      } catch {
        /* A failed check never grants execution; the pending decision remains. */
      } finally {
        refreshing = false;
      }
    };
    const refreshTimer = input.recheck
      ? setInterval(() => {
          void refresh();
        }, 500)
      : undefined;
    try {
      decision = await this.approvals.port.awaitApproval(
        hold.ownership.runId,
        input.callId,
        waiting
      );
    } finally {
      if (refreshTimer) clearInterval(refreshTimer);
    }
    if (input.signal.aborted || hold.abort.signal.aborted || hold.lost) {
      if (!hold.cancelled && (hold.lost || hold.disposing))
        hold.resumableApprovals?.add(String(input.callId));
      return 'cancelled';
    }
    if (changed?.aborted) {
      await this.approvals.port.decideApproval({
        runId: hold.ownership.runId,
        callId: input.callId,
        decision: 'rejected',
        requestDigest: argumentsDigest,
        decidedBy: 'policy:denied:TOOL_INPUT_CHANGED',
        now: new Date()
      });
      return 'input-changed';
    }
    if (decision === 'approved-by-policy') return 'allowed-by-policy';
    if (decision === 'approved') return 'allowed-once';
    if (decision === 'rejected') return policyRejected ? 'unavailable' : 'rejected';
    if (decision === 'expired') return 'expired';
    // Cancellation and expiry both deny, but keep their distinct recovery guidance.
    return 'cancelled';
  }
}

function existingApprovalDecision(
  toolName: string,
  argumentsDigest: string,
  record: Pick<
    BridgedToolApprovalRecord,
    'status' | 'toolName' | 'argumentsDigest' | 'decidedBy' | 'expiresAt'
  >
): PreToolDecision | undefined {
  if (record.status === 'pending') return undefined;
  if (record.status === 'approved') {
    if (record.toolName !== toolName || record.argumentsDigest !== argumentsDigest)
      return {
        kind: 'deny',
        reason: `tool "${toolName}" requires approval, but no approval channel is available`
      };
    return undefined;
  }
  if (record.status === 'rejected') {
    if (
      record.toolName === toolName &&
      record.argumentsDigest === argumentsDigest &&
      !record.decidedBy?.startsWith('policy:denied:')
    )
      return {
        kind: 'deny',
        reason: `工具“${toolName}”未获批准，本次未执行。请保留已完成的工作，勿重复申请或绕过审批。`,
        info: { name: 'ToolApprovalError', code: 'TOOL_APPROVAL_REJECTED' }
      };
    return {
      kind: 'deny',
      reason: `tool "${toolName}" requires approval, but no approval channel is available`
    };
  }
  if (record.decidedBy === 'expired' || Date.parse(record.expiresAt) <= Date.now())
    return {
      kind: 'deny',
      reason: '工具审批已超时，本次未执行。'
    };
  return {
    kind: 'deny',
    reason: `tool "${toolName}" requires approval, but no approval channel is available`
  };
}

function approvalIdentity(tool: string, args: unknown): string | null {
  const policy = toolApproval(tool);
  if (!policy || !args || typeof args !== 'object' || Array.isArray(args)) return null;
  try {
    const normalized = policy.normalize(tool, args as Record<string, unknown>);
    return sealModelDispatchInput({ tool, arguments: normalized }).requestDigest;
  } catch {
    return null;
  }
}

function matchingOutcomeSinceUserInput(
  agent: Agent,
  tool: string,
  currentCallId: string,
  args: unknown,
  outcome: 'rejected' | 'succeeded' | ToolCancellationPolicy
): 'match' | 'unreadable' | null {
  const identify = (input: unknown) =>
    typeof outcome === 'object'
      ? sealModelDispatchInput({ tool, arguments: input }).requestDigest
      : approvalIdentity(tool, input);
  const identity = identify(args);
  if (!identity || !agent.session) return null;
  const events = agent.session.workingEvents();
  const lastUser = events.findLastIndex(
    (event) => event.type === 'user/message' && event.data.source.kind === 'user'
  );
  const calls = new Map<string, string | null>();
  for (const event of events.slice(lastUser + 1)) {
    if (event.type === 'tool/call' && event.data.name === tool) {
      try {
        calls.set(String(event.data.callId), identify(JSON.parse(event.data.arguments)));
      } catch {
        // An unreadable declaration cannot establish whether the action differs.
        calls.set(String(event.data.callId), null);
      }
    } else if (
      event.type === 'tool/result' &&
      String(event.data.message.toolCallId) !== String(currentCallId) &&
      calls.has(String(event.data.message.toolCallId))
    ) {
      const prior = calls.get(String(event.data.message.toolCallId));
      const rejected = event.data.error?.code === 'TOOL_APPROVAL_REJECTED';
      if (typeof outcome === 'object') {
        if (
          prior === identity &&
          (rejected || (!event.data.message.isError && outcome.cancelled(event.data.meta)))
        )
          return 'match';
      } else if (outcome === 'rejected' ? rejected : !event.data.message.isError) {
        if (prior === null) return 'unreadable';
        if (prior === identity) return 'match';
      }
    }
  }
  return null;
}
