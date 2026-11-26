import { z } from 'zod';
import { SqliteSessionPeerAccess, type SessionPeerBinding } from '@keeco/session/portable';
import { mobileControlPayloads } from '@keeco/contracts/mobile-control';
import {
  effectiveApprovalMode,
  toolUserArguments,
  approvalDigest
} from '@keeco/agent-runtime/portable';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { TrustedSessionStores } from './trusted-session-entries.js';
import type { openMobileHarness } from './harness-runtime.js';

type Runtime = Awaited<ReturnType<typeof openMobileHarness>>;
class ControlRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}
/** Thin ABI projection over the same durable owners; caller identity is never accepted. */
export function buildTrustedControlEntries(input: {
  resolveOwner(): Promise<TrustedLocalOwnerView | null>;
  runtime(): Promise<Runtime | null>;
  stores(): TrustedSessionStores;
  refresh(tenantId: string, sessionId: string): Promise<void>;
  kick(): void;
  now(): number;
  peerAccess?: SessionPeerBinding;
}): Map<string, TrustedEntryHandler> {
  const actor = async () => {
    const localOwner = await input.resolveOwner();
    if (!localOwner?.scope)
      throw new ControlRefusal(401, 'decision_authentication_required', '请重新打开 KeeCo。');
    return {
      ownerId: localOwner.ownerId,
      tenantId: localOwner.scope.tenantId,
      userId: localOwner.scope.userId
    };
  };
  const runtime = async () => {
    const value = await input.runtime();
    if (!value) throw new ControlRefusal(503, 'execution_unavailable', '执行服务暂不可用。');
    return value;
  };
  const ownRun = async (runId: string) => {
    const identity = await actor();
    const run = await input.stores().runs.getRun(runId);
    if (
      !run ||
      run.tenantId !== identity.tenantId ||
      run.input.principal?.subject.kind !== 'user' ||
      run.input.principal.subject.id !== identity.userId
    )
      throw new ControlRefusal(404, 'RUN_NOT_FOUND', '任务不存在或无权访问。');
    if (run.input.sessionContext && !(await input.stores().runs.revalidateSessionRun(run.id)).ok)
      throw new ControlRefusal(403, 'permission_denied', '无权访问该会话。');
    return { identity, run };
  };
  const wrap =
    (handler: TrustedEntryHandler): TrustedEntryHandler =>
    async (raw) => {
      try {
        return await handler(raw);
      } catch (error) {
        if (error instanceof z.ZodError)
          return { ok: false, status: 400, code: 'invalid_request', message: '请求参数不合法。' };
        if (error instanceof ControlRefusal)
          return { ok: false, status: error.status, code: error.code, message: error.message };
        const code =
          error instanceof Error && error.message.startsWith('decision_')
            ? error.message
            : 'execution_unavailable';
        return {
          ok: false,
          status:
            code === 'execution_unavailable' ? 503 : code === 'decision_not_found' ? 404 : 409,
          code,
          message:
            code === 'decision_input_changed'
              ? '任务输入已更新，这项决策已失效。'
              : '状态或权限已变化，请刷新后重试。'
        };
      }
    };
  const refresh = async (run: { tenantId: string; sessionId?: string | null }) => {
    input.kick();
    if (run.sessionId) await input.refresh(run.tenantId, run.sessionId);
  };
  const entries: [string, TrustedEntryHandler][] = [
    [
      'run.approvals',
      async (raw) => {
        const { runId } = mobileControlPayloads['run.approvals'].parse(raw);
        const { run } = await ownRun(runId);
        const owner = await runtime();
        const calls = await input.stores().runs.listCalls(runId);
        return {
          approvals: [
            ...calls
              .filter((call) => call.approval)
              .map((call) => ({
                callId: call.id,
                generation: call.generation,
                capabilityId: call.capabilityId,
                capabilityVersion: call.capabilityVersion,
                arguments: toolUserArguments(call.input),
                sideEffect: call.sideEffect,
                ...call.approval,
                actionable:
                  call.approval?.status === 'pending' &&
                  call.status === 'intended' &&
                  run.status === 'running' &&
                  !run.barrier.active &&
                  call.generation === run.leaseGeneration &&
                  call.approval.requestDigest === approvalDigest(run, call)
              })),
            ...(await owner.approvals.listApprovals(runId)).map((record) => ({
              callId: record.callId,
              generation: run.leaseGeneration,
              capabilityId: record.toolName,
              arguments: record.argumentsJson === null ? {} : JSON.parse(record.argumentsJson),
              requestDigest: record.argumentsDigest,
              status: record.status,
              requestedAt: record.requestedAt,
              decidedAt: record.decidedAt,
              decidedBy: record.decidedBy,
              actionable:
                record.status === 'pending' &&
                run.status === 'running' &&
                !run.barrier.active &&
                Date.parse(record.expiresAt) > input.now()
            }))
          ]
        };
      }
    ],
    [
      'run.approval.decide',
      async (raw) => {
        const { runId, callId, generation, ...decision } =
          mobileControlPayloads['run.approval.decide'].parse(raw);
        const { identity, run } = await ownRun(runId);
        if (
          run.status !== 'running' ||
          run.barrier.active ||
          (generation !== undefined && generation !== run.leaseGeneration)
        )
          throw new ControlRefusal(409, 'APPROVAL_REFUSED', '授权请求已失效。');
        const owner = await runtime();
        if (run.executionKind === 'harness') {
          const result = await owner.approvals.decideApproval(
            { runId, callId, ...decision, decidedBy: identity.userId, now: new Date(input.now()) },
            input.peerAccess
              ? [SqliteSessionPeerAccess.commitGuard(input.peerAccess, 'approval.respond')]
              : []
          );
          if (result.outcome === 'refused')
            throw new ControlRefusal(
              result.reason === 'not-found' ? 404 : 409,
              'APPROVAL_REFUSED',
              '授权请求或策略已变化。'
            );
          await refresh(run);
          return {
            outcome: result.outcome,
            approval: {
              requestDigest: result.record.argumentsDigest,
              status: result.record.status,
              requestedAt: result.record.requestedAt,
              decidedAt: result.record.decidedAt,
              decidedBy: result.record.decidedBy
            }
          };
        }
        const result = await input.stores().runs.decideApproval(
          {
            runId,
            callId,
            ...decision,
            principal: {
              ...run.input.principal!,
              ...(input.peerAccess
                ? { source: 'peer-device' as const, peerAccess: input.peerAccess }
                : {})
            },
            now: new Date(input.now())
          },
          input.peerAccess
            ? async () => [
                SqliteSessionPeerAccess.commitGuard(input.peerAccess!, 'approval.respond')
              ]
            : undefined
        );
        if (result.outcome === 'rejected')
          throw new ControlRefusal(409, 'APPROVAL_REFUSED', '授权请求已失效。');
        await refresh(run);
        return result;
      }
    ],
    [
      'run.approval.mode.get',
      async (raw) => {
        const { runId } = mobileControlPayloads['run.approvals'].parse(raw);
        const { run } = await ownRun(runId);
        return {
          mode: effectiveApprovalMode(run) ?? 'on_demand',
          revision: run.approvalPolicy?.revision ?? 0
        };
      }
    ],
    [
      'run.approval.mode.set',
      async (raw) => {
        const { runId, ...change } = mobileControlPayloads['run.approval.mode.set'].parse(raw);
        const { run } = await ownRun(runId);
        const result = await input.stores().runs.changeApprovalMode!({
          runId,
          ...change,
          principal: run.input.principal!,
          now: new Date(input.now())
        });
        if (result.outcome === 'rejected')
          throw new ControlRefusal(409, 'APPROVAL_MODE_CONFLICT', '任务或权限状态已变化。');
        await refresh(run);
        return { mode: result.mode, revision: result.revision };
      }
    ],
    [
      'decision.list',
      async (raw) => {
        const { sessionId } = mobileControlPayloads['decision.list'].parse(raw);
        const identity = await actor();
        const owner = await runtime();
        const items = await owner.decisions.list(sessionId, identity);
        return {
          items,
          automatic: await owner.decisions.automaticHistory(sessionId, identity),
          preferences: await owner.decisions.preferences(sessionId)
        };
      }
    ],
    [
      'decision.answer',
      async (raw) => {
        const { sessionId, decisionId, digest, choice } =
          mobileControlPayloads['decision.answer'].parse(raw);
        const identity = await actor();
        const owner = await runtime();
        const answer = await owner.decisions.answer(sessionId, decisionId, identity, {
          digest,
          choice
        });
        input.kick();
        await owner.router.route(answer.runId);
        await input.refresh(identity.tenantId, sessionId);
        return { accepted: true, duplicate: answer.duplicate };
      }
    ],
    [
      'decision.preferences.get',
      async (raw) => {
        const { sessionId } = mobileControlPayloads['decision.list'].parse(raw);
        const identity = await actor();
        const owner = await runtime();
        await owner.decisions.list(sessionId, identity);
        return owner.decisions.preferences(sessionId);
      }
    ],
    // Historical ABI names only; these preferences belong to the local owner.
    [
      'decision.account.preferences.get',
      async (raw) => {
        mobileControlPayloads['decision.account.preferences.get'].parse(raw ?? {});
        const identity = await actor();
        return (await runtime()).decisions.readAccountPreferences(identity);
      }
    ]
  ];
  return new Map(entries.map(([name, handler]) => [name, wrap(handler)]));
}
