import { runApprovalModeChangeSchema, toolApprovalDecisionSchema } from '@keeco/contracts';
import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import {
  callApprovalActionable,
  effectiveApprovalMode,
  toolUserArguments,
  type ExecutionPrincipal,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime/portable';
import type { CapabilityPermissions } from './capability-permissions-core.js';

export interface BridgedApprovalRecordView {
  readonly approvalReason?:
    'mandatory-confirmation' | 'operation-confirmation' | 'delegation-required';
  readonly callId: string;
  readonly toolName: string;
  readonly argumentsDigest: string;
  readonly argumentsJson: string | null;
  readonly status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
}

/** The approvals a bridged loop asks for; disjoint from the ledger's call approvals. */
export interface BridgedApprovals {
  listApprovals(runId: string): Promise<readonly BridgedApprovalRecordView[]>;
  decideApproval(input: {
    readonly runId: string;
    readonly callId: string;
    readonly decision: 'approved' | 'rejected';
    readonly requestDigest: string;
    readonly decidedBy: string;
    readonly now: Date;
  }): Promise<
    | { readonly outcome: 'decided'; readonly record: BridgedApprovalRecordView }
    | {
        readonly outcome: 'refused';
        readonly reason: 'not-found' | 'not-pending' | 'expired' | 'digest-mismatch';
      }
  >;
}

export interface RunPermissionDecision {
  readonly runId: string;
  readonly callId: string;
  readonly requestDigest: string;
  readonly decision: 'approved' | 'rejected';
  readonly principal: ExecutionPrincipal;
}

export interface RunPermissionOutcome {
  ok: boolean;
  missing?: boolean;
  reason?: string;
  result?: unknown;
}

/**
 * Decides one pending approval in the store that owns the call. A rejection is
 * recorded through the permission authority, so the refused capability is not
 * asked for again in the same run.
 */
export function runPermissionDecision(owners: {
  store: Pick<RunStore, 'getRun' | 'decideApproval'>;
  capabilityPermissions?: Pick<CapabilityPermissions, 'reject'> | undefined;
  bridgedApprovals?: BridgedApprovals | undefined;
  /** Runs after a durable decision. */
  decided(run: RunRecord): Promise<void>;
}): (input: RunPermissionDecision) => Promise<RunPermissionOutcome> {
  return async ({ runId, callId, requestDigest, decision, principal }) => {
    const run = await owners.store.getRun(runId);
    if (
      !run ||
      run.tenantId !== principal.tenantId ||
      run.workspaceId !== principal.workspaceId ||
      run.input.principal?.subject.id !== principal.subject.id
    )
      return { ok: false, missing: true, reason: 'not-found' };
    if (decision === 'rejected' && owners.capabilityPermissions) {
      try {
        await owners.capabilityPermissions.reject(run, callId, requestDigest, principal);
      } catch {
        return { ok: false, missing: false, reason: 'permission_request_stale' };
      }
      await owners.decided(run);
      return { ok: true, result: { outcome: 'decided' } };
    }
    const bridged = (await owners.bridgedApprovals?.listApprovals(runId))?.find(
      (row) => row.callId === callId
    );
    if (bridged) {
      const decided = await owners.bridgedApprovals!.decideApproval({
        runId,
        callId,
        requestDigest,
        decision,
        decidedBy: principal.subject.id,
        now: new Date()
      });
      if (decided.outcome === 'refused')
        return { ok: false, missing: decided.reason === 'not-found', reason: decided.reason };
      await owners.decided(run);
      return {
        ok: true,
        result: {
          outcome: decided.outcome,
          approval: {
            requestDigest: decided.record.argumentsDigest,
            status: decided.record.status,
            requestedAt: decided.record.requestedAt,
            decidedAt: decided.record.decidedAt,
            decidedBy: decided.record.decidedBy
          }
        }
      };
    }
    const result = await owners.store.decideApproval({
      runId,
      callId,
      requestDigest,
      decision,
      principal,
      now: new Date()
    });
    if (result.outcome === 'rejected')
      return { ok: false, missing: result.reason === 'not-found', reason: result.reason };
    await owners.decided(run);
    return { ok: true, result };
  };
}

export interface RunApprovalRouteContext {
  readonly store: Pick<RunStore, 'getRun' | 'listCalls' | 'changeApprovalMode'>;
  readonly bridgedApprovals?: Pick<BridgedApprovals, 'listApprovals'> | undefined;
  /** The human caller's principal when the caller owns this run, else null. */
  owner(run: RunRecord): Promise<ExecutionPrincipal | null>;
  decide(input: RunPermissionDecision): Promise<RunPermissionOutcome>;
  /** Runs after the approval mode changed. */
  changed(run: RunRecord): Promise<void>;
}

type Route = HostRoute<RunApprovalRouteContext>;

async function ownRun(ctx: RunApprovalRouteContext, params: unknown, message: string) {
  const runId = String((params as { runId?: unknown }).runId ?? '');
  const run = await ctx.store.getRun(runId);
  const principal = run ? await ctx.owner(run) : null;
  if (!run || principal?.subject.kind !== 'user')
    throw new RouteError(404, 'RUN_NOT_FOUND', message);
  return { run, principal };
}

export const getRunApprovalModeRoute = {
  method: 'GET',
  path: '/api/v1/runs/:runId/approval-mode',
  operation: 'run.approval.mode.get' as const,
  async handler(ctx, { params }) {
    const { run } = await ownRun(ctx, params, '任务不存在或无权访问');
    return {
      mode: effectiveApprovalMode(run) ?? 'on_demand',
      revision: run.approvalPolicy?.revision ?? 0
    };
  }
} satisfies Route;

export const setRunApprovalModeRoute = {
  method: 'POST',
  path: '/api/v1/runs/:runId/approval-mode',
  operation: 'run.approval.mode.set' as const,
  async handler(ctx, { params, body }) {
    const { run, principal } = await ownRun(ctx, params, '任务不存在或无权访问');
    const parsed = runApprovalModeChangeSchema.safeParse(body);
    if (!parsed.success) throw new RouteError(400, 'INVALID_APPROVAL_MODE', '权限设置不合法');
    if (!ctx.store.changeApprovalMode)
      throw new RouteError(503, 'UNAVAILABLE', '当前执行器暂不支持切换权限');
    const result = await ctx.store.changeApprovalMode({
      ...parsed.data,
      runId: run.id,
      principal,
      now: new Date()
    });
    if (result.outcome === 'rejected')
      throw new RouteError(
        result.reason === 'not-found' ? 404 : 409,
        'APPROVAL_MODE_CONFLICT',
        '任务或权限状态已变化，请刷新后重试'
      );
    await ctx.changed((await ctx.store.getRun(run.id)) ?? run);
    return { mode: result.mode, revision: result.revision };
  }
} satisfies Route;

export const listRunApprovalsRoute = {
  method: 'GET',
  path: '/api/v1/runs/:runId/approvals',
  operation: 'run.approvals' as const,
  async handler(ctx, { params }) {
    const { run } = await ownRun(ctx, params, 'Run not found');
    const calls = await ctx.store.listCalls(run.id);
    const bridged = (await ctx.bridgedApprovals?.listApprovals(run.id)) ?? [];
    const now = Date.now();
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
            actionable: callApprovalActionable(run, call, now)
          })),
        // A bridged ask carries only what its durable row owns; its generation
        // is the lease generation of the loop that would execute it.
        ...bridged.map((record) => ({
          callId: record.callId,
          generation: run.leaseGeneration,
          capabilityId: record.toolName,
          arguments:
            record.argumentsJson === null
              ? {}
              : (JSON.parse(record.argumentsJson) as Record<string, unknown>),
          requestDigest: record.argumentsDigest,
          status: record.status,
          requestedAt: record.requestedAt,
          decidedAt: record.decidedAt,
          decidedBy: record.decidedBy,
          actionable:
            record.status === 'pending' &&
            run.status === 'running' &&
            !run.barrier.active &&
            Date.parse(record.expiresAt) > now
        }))
      ]
    };
  }
} satisfies Route;

export const decideRunApprovalRoute = {
  method: 'POST',
  path: '/api/v1/runs/:runId/approvals/:callId',
  operation: 'run.approval.decide' as const,
  async handler(ctx, { params, body }) {
    const { run, principal } = await ownRun(ctx, params, 'Run not found');
    const parsed = toolApprovalDecisionSchema.safeParse(body);
    if (!parsed.success)
      throw new RouteError(
        400,
        'INVALID_APPROVAL',
        'A decision and exact request digest are required'
      );
    const decided = await ctx.decide({
      runId: run.id,
      callId: String((params as { callId?: unknown }).callId ?? ''),
      ...parsed.data,
      principal
    });
    if (!decided.ok)
      throw new RouteError(
        decided.missing ? 404 : 409,
        'APPROVAL_REFUSED',
        decided.reason ?? 'not-found'
      );
    return decided.result;
  }
} satisfies Route;

/** The same decision reached from a rendered permission card. */
export const decideRunPermissionRoute = {
  ...decideRunApprovalRoute,
  path: '/api/v1/genui/runs/:runId/permissions/:callId'
} satisfies Route;

export const runApprovalRoutes = [
  getRunApprovalModeRoute,
  setRunApprovalModeRoute,
  listRunApprovalsRoute,
  decideRunApprovalRoute,
  decideRunPermissionRoute
];
