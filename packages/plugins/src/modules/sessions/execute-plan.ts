import { z } from 'zod';
import {
  parseSessionPlan,
  sessionPlanCalls,
  sessionPlanSchema,
  type SessionPlan,
  type SessionPlanOperation,
  type SessionPlanOperations
} from '@keeco/contracts';
import {
  executionValueDigest,
  isBindingIntact,
  runDeadlineAt,
  toolUserArguments,
  type CallRecord,
  type RunRecord,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import { compileSessionPlan } from '@keeco/agent-runtime/graph';
import { appendProcessCheckpoints, type SessionDelegationRecord } from '@keeco/session/portable';

import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import type { SessionRuntimeHost } from './tools.js';
import { sessionPlanCallStatusLabel } from './sessionPlanTrace.js';

const MAX_RESULT_BYTES = 256 * 1024;

import type { SessionPlanHost, PlanWorkspace } from '../../libraries/evidence/ports.js';
export type { SessionPlanHost } from '../../libraries/evidence/ports.js';
const record = (fields: Record<string, Record<string, unknown>>, optional: string[] = []) => ({
  type: 'object',
  properties: fields,
  required: Object.keys(fields).filter((name) => !optional.includes(name))
});
const text = { type: 'string' };
/** Reads of this conversation, in the form a plan may make them: one fixed version, one whole text. */
const sessionReads: SessionPlanOperations = {
  'session.resource.read': {
    title: '读取资料',
    inputSchema: record({ resourceId: text, versionRef: text }),
    outputSchema: record(
      {
        resourceId: text,
        versionRef: text,
        format: text,
        digest: text,
        text,
        nextOffset: { type: ['integer', 'null'] }
      },
      ['nextOffset']
    )
  },
  'session.member.result': {
    title: '引用成员结论',
    inputSchema: record({ delegationId: text }),
    outputSchema: record({
      delegationId: text,
      childRunId: text,
      resultDigest: text,
      result: text,
      memberRole: text
    })
  }
};

/** Models may write a tool the way it is named on the wire. */
function namedTools(raw: unknown, run: RunRecord): SessionPlan {
  const plan = structuredClone(raw) as SessionPlan;
  const wire = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '_');
  const tools = run.binding!.tools.map((tool) => tool.capability);
  for (const { call } of sessionPlanCalls(plan)) {
    const named = tools.filter((tool) => wire(tool) === wire(call.op));
    if (!tools.includes(call.op) && named.length === 1) call.op = named[0]!;
  }
  return parseSessionPlan(plan);
}

async function planOperations(
  host: SessionPlanHost,
  run: RunRecord,
  proposal: SessionPlan
): Promise<SessionPlanOperations> {
  const operations: Record<string, SessionPlanOperation> = {};
  for (const op of new Set(sessionPlanCalls(proposal).map(({ call }) => call.op))) {
    if (!run.binding!.tools.some((tool) => tool.capability === op))
      throw new Error(`session_plan_operation_unbound:${op}. Load it with tools.load first.`);
    const operation = sessionReads[op] ?? (await host.operation(run, op));
    if (!operation)
      throw new Error(
        `session_plan_operation_unsupported:${op}. A plan runs reads with a declared result that need no confirmation. Call this tool directly.`
      );
    operations[op] = operation;
  }
  return operations;
}

async function memberResult(
  owner: SessionRuntimeHost,
  ctx: ReturnType<typeof sessionToolContext>,
  id: string
) {
  const row = await owner.delegations.readMemberContribution(
    ctx.scope,
    ctx.actor,
    ctx.sessionId,
    id
  );
  const run = row?.childRunId && (await owner.planRuntime?.store.getRun(row.childRunId));
  if (
    !row ||
    !run ||
    run.status !== 'succeeded' ||
    run.parentRunId !== row.parentRunId ||
    run.tenantId !== ctx.scope.tenantId ||
    run.input.sessionContext?.sessionId !== ctx.sessionId ||
    run.binding?.graph?.fragment ||
    !(run.binding?.agent || run.binding?.model) ||
    !row.resultDigest
  )
    throw new Error('session_member_result_unavailable');
  let output: unknown = run.output;
  if (row.resultSchema.type !== 'string') {
    try {
      output = JSON.parse(run.output ?? '');
    } catch {
      throw new Error('session_member_evidence_mismatch');
    }
  }
  if (executionValueDigest(output) !== executionValueDigest(row.result))
    throw new Error('session_member_evidence_mismatch');
  const result = typeof row.result === 'string' ? row.result : JSON.stringify(row.result);
  if (!result || result.length > 20000) throw new Error('session_member_result_size');
  return {
    delegationId: row.id,
    childRunId: run.id,
    resultDigest: row.resultDigest,
    result,
    memberRole:
      typeof row.context.inputs.role === 'string'
        ? row.context.inputs.role.slice(0, 80)
        : '协作成员'
  };
}

async function verifyWorkspace(
  workspace: PlanWorkspace | undefined,
  ctx: ReturnType<typeof sessionToolContext>,
  calls: CallRecord[],
  signal?: AbortSignal
) {
  const actor = { tenantId: ctx.scope.tenantId, userId: ctx.actor.id };
  const projectId = calls[0]?.result?.projectId;
  const revoked = new Error('session_plan_result_access_revoked');
  if (!workspace || typeof projectId !== 'string' || !projectId) throw revoked;
  const checkTarget = async () => {
    const target = await workspace.target(actor, ctx.sessionId);
    if (!target || !('projectId' in target) || target.projectId !== projectId) throw revoked;
    return target.revision;
  };
  const check = async () => {
    const revision = await checkTarget();
    const seen = new Map<string, string>();
    for (const call of calls) {
      signal?.throwIfAborted();
      const receipt = call.result;
      if (receipt?.projectId !== projectId || receipt.folderRevision !== revision) throw revoked;
      if (call.capabilityId !== 'workspace.files.read') continue;
      const { path, expectedVersion } = toolUserArguments(call.input);
      const file = receipt.file as Record<string, unknown> | undefined;
      if (
        typeof path !== 'string' ||
        !receipt.fileId ||
        file?.path !== path ||
        typeof file.version !== 'number' ||
        (expectedVersion !== undefined && expectedVersion !== file.version)
      )
        throw revoked;
      // Pages share a file version and scoped instructions. Verify that source once per path.
      if (!seen.has(path)) {
        const current = await workspace.files.read(actor, projectId, path, 0, file.version, {
          start: 1,
          count: 1
        });
        if (
          !('projectId' in current) ||
          current.projectId !== projectId ||
          !('fileId' in current) ||
          ('folderRevision' in current && current.folderRevision !== revision)
        )
          throw revoked;
        seen.set(
          path,
          executionValueDigest([
            current.fileId,
            current.file,
            'instructions' in current ? current.instructions : null
          ])
        );
      }
      if (seen.get(path) !== executionValueDigest([receipt.fileId, file, receipt.instructions]))
        throw revoked;
    }
    if ((await checkTarget()) !== revision) throw revoked;
  };
  try {
    if (workspace.withWorkspaceRead)
      await workspace.withWorkspaceRead(actor, ctx.sessionId, projectId, check);
    else await check();
  } catch {
    signal?.throwIfAborted();
    throw revoked;
  }
}

async function verifyResultSources(
  owner: SessionRuntimeHost,
  parent: RunRecord,
  ctx: ReturnType<typeof sessionToolContext>,
  calls: CallRecord[],
  signal?: AbortSignal
) {
  const workspace: CallRecord[] = [];
  for (const call of calls) {
    signal?.throwIfAborted();
    if (call.status !== 'succeeded') continue;
    if (!Object.hasOwn(sessionReads, call.capabilityId)) {
      if (
        !(await owner.planRuntime?.operation(
          parent,
          call.capabilityId,
          toolUserArguments(call.input)
        ))
      )
        throw new Error('session_plan_result_access_revoked');
      if (call.capabilityId.startsWith('workspace.files.')) workspace.push(call);
      continue;
    }
    if (call.capabilityId === 'session.member.result') {
      const current = await memberResult(owner, ctx, String(call.input.delegationId));
      if (
        current.resultDigest !== call.result?.resultDigest ||
        current.childRunId !== call.result?.childRunId
      )
        throw new Error('session_plan_member_evidence_changed');
      continue;
    }
    const source = await owner.resources.describe(
      ctx.scope,
      ctx.actor,
      ctx.sessionId,
      String(call.input.resourceId),
      String(call.input.versionRef)
    );
    if (!source || source.digest !== call.result?.digest)
      throw new Error('session_plan_result_access_revoked');
  }
  if (workspace.length) await verifyWorkspace(owner.planRuntime?.workspace, ctx, workspace, signal);
}

function planTrace(
  declared: ReturnType<typeof sessionPlanCalls>,
  calls: CallRecord[],
  settled: boolean
) {
  const reads = new Map<string, CallRecord[]>();
  for (const call of calls) {
    const node = (call.input.graphRequest as { nodeId: string }).nodeId;
    reads.set(node, [...(reads.get(node) ?? []), call]);
  }
  return declared.flatMap(({ call: { id: node }, branch }, index) => {
    const made = reads.get('op' + (index + 1)) ?? [];
    const call = made.at(-1);
    if (!call) return [];
    return [
      {
        node,
        ...(branch ? { branch } : {}),
        operation: call.capabilityId,
        callId: call.id,
        status: call.status,
        ...(made.length > 1 ? { reads: made.length } : {}),
        ...(settled && call.capabilityId === 'session.member.result' && call.result
          ? {
              memberRunId: call.result.childRunId,
              memberRole: call.result.memberRole,
              resultDigest: call.result.resultDigest
            }
          : {})
      }
    ];
  });
}

async function verifySettlement(
  owner: SessionRuntimeHost,
  parent: RunRecord,
  ctx: ReturnType<typeof sessionToolContext>,
  proposal: SessionPlan,
  row: SessionDelegationRecord,
  child: RunRecord,
  calls: CallRecord[],
  signal?: AbortSignal
) {
  const fragment = child.binding?.graph?.fragment;
  if (
    row.tenantId !== ctx.scope.tenantId ||
    row.sessionId !== ctx.sessionId ||
    row.parentRunId !== parent.id ||
    row.childRunId !== child.id ||
    child.parentRunId !== parent.id ||
    child.tenantId !== ctx.scope.tenantId ||
    child.workspaceId !== parent.workspaceId ||
    child.input.sessionContext?.sessionId !== ctx.sessionId ||
    child.input.sessionContext.parentRunId !== parent.id ||
    !child.binding ||
    !isBindingIntact(child.binding) ||
    fragment?.parentRunId !== parent.id ||
    fragment.callId !== ctx.callId ||
    executionValueDigest(fragment.proposal) !== executionValueDigest(proposal) ||
    child.status !== 'succeeded' ||
    row.state !== 'settled' ||
    !row.resultValid ||
    !row.resultDigest ||
    !child.output ||
    executionValueDigest(JSON.parse(child.output)) !== executionValueDigest(row.result)
  )
    throw new Error('session_plan_settlement_mismatch');
  if (new TextEncoder().encode(child.output).length > MAX_RESULT_BYTES)
    throw new Error('session_plan_result_too_large. Return fewer fields or narrow the request.');
  const declared = sessionPlanCalls(proposal);
  const trace = planTrace(declared, calls, true);
  if (
    declared.some(
      ({ call }) =>
        !call.each &&
        !trace.some(
          (step) =>
            step.node === call.id && step.operation === call.op && step.status === 'succeeded'
        )
    )
  )
    throw new Error('session_plan_result_access_revoked');
  await verifyResultSources(owner, parent, ctx, calls, signal);
  return trace;
}

export async function authorizePlanEvidence(
  owner: SessionRuntimeHost | null | undefined,
  parent: RunRecord,
  evidence: RunToolEvidence,
  signal?: AbortSignal
) {
  const host = owner?.planRuntime;
  if (
    !owner ||
    !host ||
    !evidence.arguments ||
    !parent.binding ||
    !evidence.callId.startsWith('tool:')
  )
    throw new Error('session_plan_evidence_unavailable');
  const ctx = sessionToolContext(parent, { callId: evidence.callId.slice(5) });
  const receipt = JSON.parse(evidence.result.content);
  if (
    receipt?.status !== 'succeeded' ||
    typeof receipt.delegationId !== 'string' ||
    !(await host.store.revalidateSessionRun?.(parent.id))?.ok
  )
    throw new Error('session_plan_evidence_unavailable');
  const row = await owner.delegations.getDelegation(ctx.scope, ctx.sessionId, receipt.delegationId);
  if (
    !row?.childRunId ||
    row.parentRunId !== parent.id ||
    row.childRunId !== receipt.childRunId ||
    row.resultDigest !== receipt.resultDigest ||
    executionValueDigest(row.result) !== executionValueDigest(receipt.result)
  )
    throw new Error('session_plan_settlement_mismatch');
  const child = await host.store.getRun(row.childRunId);
  if (!child || child.binding?.graph?.planDigest !== receipt.planDigest)
    throw new Error('session_plan_child_mismatch');
  const trace = await verifySettlement(
    owner,
    parent,
    ctx,
    namedTools(JSON.parse(evidence.arguments.content), parent),
    row,
    child,
    await host.store.listCalls(child.id),
    signal
  );
  if (
    executionValueDigest(trace) !== executionValueDigest(receipt.nodes) ||
    !(await host.store.revalidateSessionRun?.(parent.id))?.ok
  )
    throw new Error('session_plan_result_access_revoked');
}

export function sessionPlanTools(
  resolve: () => SessionRuntimeHost | null
): BuiltinToolContribution[] {
  return [
    {
      id: 'session.member.result',
      sideEffect: 'none',
      parallelRead: true,
      description:
        'Read one verified, settled member contribution from your delegations in this conversation. Includes the actual member run and result digest. For versioned tasks use session.delegations to recheck the current sources.',
      schema: z.strictObject({ delegationId: z.string().min(1).max(256) }),
      async run(args, run, _signal, dispatch) {
        const ctx = sessionToolContext(run, dispatch);
        const owner = resolve();
        if (!owner) throw new Error('session_tool_context_required');
        return memberResult(owner, ctx, String(args.delegationId));
      }
    },
    {
      id: 'agent.executePlan',
      sideEffect: 'idempotent',
      description:
        'Run several dependent reads in one call when each next argument is already known to come from an earlier result. For a single read use the ordinary tool. op is any loaded read with a declared result, such as calendar and todo reads, session.resource.read and session.member.result. Each steps entry is either {id,op,args} or exactly {parallel,join}. Put calls inside each named branch. Values are {input:"slot"}, {literal:"value"} or {from:"A.field"}. Paged reads are followed to the end. When only some entries, a count or a total is needed, name it in the compute of the call and return that instead of the list, e.g. {"id":"C","op":"os.reminders.list","args":{},"compute":{"urgent":{"list":"reminders","where":{"priority":{"literal":"high"}},"count":true}}} gives "C.urgent". The plan stops before the next call when a field is missing, a list does not match, or an expected version differs, and reports why. Example, the events of one calendar beside the todos: {"version":"session-plan/v1","title":"核对下周安排","inputs":{"from":"2026-01-05T00:00:00+08:00","to":"2026-01-12T00:00:00+08:00"},"steps":[{"parallel":{"calendar":[{"id":"A","op":"connector.feishu-calendar.list-calendars","args":{}},{"id":"B","op":"connector.feishu-calendar.read-events","each":{"from":"A.calendars","where":{"title":{"literal":"项目组"}},"max":1},"args":{"calendarId":{"item":"id"},"from":{"input":"from"},"to":{"input":"to"}}}],"todos":[{"id":"C","op":"os.reminders.list","args":{}}]},"join":{"mode":"all","export":{"events":"calendar.B.items","todos":"todos.C.reminders"}}}],"return":["events","todos"]}. Join export keys are simple identifiers, returned by name.',
      schema: sessionPlanSchema,
      executionTimeoutMs: 125000,
      async run(args, parent, signal, dispatch) {
        const ctx = sessionToolContext(parent, dispatch);
        const owner = resolve();
        const host = owner?.planRuntime;
        const native = dispatch?.native;
        if (
          !owner ||
          !host ||
          !native ||
          !parent.binding ||
          parent.binding.graph ||
          parent.binding.agent ||
          native.runId !== parent.id ||
          native.callId !== 'tool:' + ctx.callId
        )
          throw new Error('session_plan_native_dispatch_required');
        const guard = async () => {
          signal?.throwIfAborted();
          const intent = await host.store.readNativeToolDispatch(native);
          if (
            !intent ||
            intent.capabilityId !== 'agent.executePlan' ||
            executionValueDigest(intent.arguments) !== executionValueDigest(args) ||
            !(await host.store.revalidateSessionRun?.(parent.id))?.ok
          )
            throw new Error('session_plan_dispatch_expired');
        };
        await guard();
        const proposal = namedTools(args, parent);
        const { plan, operations } = compileSessionPlan(
          proposal,
          parent.binding.tools,
          await planOperations(host, parent, proposal)
        );
        const id = await host.commandId(parent.tenantId, ctx.sessionId, 'session-plan:' + ctx.key);
        const declared = sessionPlanCalls(proposal);
        const delegation = await owner.delegations.delegate(ctx.scope, ctx.actor, ctx.sessionId, {
          delegationId: id,
          parentRunId: parent.id,
          taskPrompt: proposal.title,
          sessionPlan: { callId: ctx.callId, proposal, operations },
          resultSchema: { type: 'object' }
        });
        if (delegation.outcome === 'refused')
          throw new Error(delegation.code + ': ' + delegation.message);
        const stored = (
          delegation.delegation.authorityCeiling as { sessionPlan?: { proposal?: unknown } } | null
        )?.sessionPlan;
        if (
          delegation.delegation.parentRunId !== parent.id ||
          executionValueDigest(stored?.proposal ?? null) !== executionValueDigest(proposal)
        )
          throw new Error('session_plan_call_conflict');
        const deadline = Math.min(
          parent.createdAt.getTime() + (parent.budget.runDeadlineMs ?? Infinity),
          Date.now() + 120000,
          runDeadlineAt(parent) ?? Infinity
        );
        const awaitResult = async () => {
          let publishedStart = false;
          while (Date.now() < deadline) {
            await guard();
            const row = await owner.delegations.getDelegation(ctx.scope, ctx.sessionId, id);
            if (!row || (!row.childRunId && (row.state === 'failed' || row.state === 'canceled')))
              return {
                status: row?.state ?? 'failed',
                code: row?.failure?.code ?? 'session_plan_child_unavailable',
                delegationId: id,
                ...(row?.childRunId ? { childRunId: row.childRunId } : {})
              };
            // The delegation owner validates the output contract and settles the child budget.
            const terminal = ['settled', 'failed', 'canceled'].includes(row.state);
            // A pending poll needs only the delegation state. Decode the child
            // binding/input for the initial projection and terminal validation.
            const child =
              row.childRunId &&
              (!publishedStart || terminal) &&
              (await host.store.getRun(row.childRunId));
            if (child && (!publishedStart || terminal)) {
              if (
                child.binding?.graph?.planDigest !== plan.digest ||
                child.input.sessionContext?.parentRunId !== parent.id
              )
                throw new Error('session_plan_child_mismatch');
              const calls = await host.store.listCalls(child.id);
              const trace =
                row.state === 'settled'
                  ? await verifySettlement(owner, parent, ctx, proposal, row, child, calls, signal)
                  : planTrace(declared, calls, false);
              if (row.state === 'settled') await guard();
              const status =
                row.state === 'settled'
                  ? 'succeeded'
                  : row.state === 'failed'
                    ? 'failed'
                    : row.state === 'canceled'
                      ? 'cancelled'
                      : 'running';
              const summary = declared
                .map(({ call, branch }) => {
                  const step = trace.find((entry) => entry.node === call.id);
                  return [
                    branch && '分支 ' + branch,
                    call.id,
                    operations[call.op]!.title,
                    terminal && (step ? sessionPlanCallStatusLabel(step.status) : '未执行'),
                    terminal && step?.reads && step.reads + ' 次读取',
                    step?.memberRunId && String(step.memberRole) + ' · Run ' + step.memberRunId
                  ]
                    .filter(Boolean)
                    .join(' · ');
                })
                .join('\n');
              await appendProcessCheckpoints(host.sessions, ctx.scope, ctx.sessionId, [
                {
                  actor: { type: 'service', id: 'session-plan' },
                  audience: 'members',
                  itemId: 'session-plan:' + id,
                  eventId: 'session-plan:' + id + ':' + (terminal ? 'terminal' : 'submitted'),
                  generation: 1,
                  revision: terminal ? 2 : 1,
                  now: terminal ? child.updatedAt : child.createdAt,
                  process: {
                    version: 1,
                    kind: 'session.plan.execution',
                    role: 'progress',
                    status,
                    runId: parent.id,
                    groupId: child.id,
                    inputSeq:
                      parent.input.sessionContext!.answeringInputSeq ??
                      parent.input.sessionContext!.sourceInputSeq,
                    title: proposal.title,
                    visibility: 'visible',
                    summary
                  }
                }
              ]);
              publishedStart = true;
              if (terminal) {
                await guard();
                return {
                  status,
                  delegationId: id,
                  childRunId: child.id,
                  planDigest: plan.digest,
                  nodes: trace,
                  ...(status === 'succeeded'
                    ? { result: row.result, resultDigest: row.resultDigest }
                    : { failure: row.failure ?? child.failure })
                };
              }
            }
            await owner.delegations.waitForSettlement(
              ctx.scope,
              ctx.sessionId,
              id,
              Math.min(1000, deadline - Date.now()),
              signal
            );
          }
          throw new Error('session_plan_deadline');
        };
        return dispatch.waitForChild && signal
          ? dispatch.waitForChild(awaitResult, signal)
          : awaitResult();
      }
    }
  ];
}
