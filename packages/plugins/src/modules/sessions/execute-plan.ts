import { z } from 'zod';
import { parseSessionPlan, sessionPlanSchema, type SessionPlanCall } from '@keeco/contracts';
import {
  executionValueDigest,
  runDeadlineAt,
  type CallRecord,
  type RunStore
} from '@keeco/agent-runtime';
import { compileSessionPlan } from '@keeco/agent-runtime/graph';
import { appendProcessCheckpoints, type SessionStore } from '@keeco/session';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import type { SessionRuntimeHost } from './tools.js';
import { sessionPlanCallStatusLabel } from './sessionPlanTrace.js';

export interface SessionPlanHost {
  store: Pick<RunStore, 'readNativeToolDispatch' | 'getRun' | 'listCalls' | 'revalidateSessionRun'>;
  sessions: Pick<SessionStore, 'appendEvents'>;
  commandId(tenantId: string, sessionId: string, key: string): Promise<string>;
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
  const result = typeof row.result === 'string' ? row.result : JSON.stringify(row.result);
  if (run.output !== result) throw new Error('session_member_evidence_mismatch');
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

async function verifyResultSources(
  owner: SessionRuntimeHost,
  ctx: ReturnType<typeof sessionToolContext>,
  calls: CallRecord[]
) {
  for (const call of calls) {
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
}

export function sessionPlanTools(
  resolve: () => SessionRuntimeHost | null
): BuiltinToolContribution[] {
  return [
    {
      id: 'session.member.result',
      sideEffect: 'none',
      description:
        'Read one verified, settled member contribution from your delegations in this conversation. Includes the actual member run and result digest.',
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
        'For known dependencies, run read-only calls in a child graph. For a single read use the ordinary tool. Each steps entry is either {id,op,args} or exactly {parallel,join}. Put calls inside each named branch. Parameter values are {input:"slot"}, {literal:"value"} or {from:"A.field"}. Example with two independent reads: {"version":"session-plan/v1","title":"核对资料","inputs":{"doc":"RESOURCE","rev":"VERSION"},"steps":[{"parallel":{"content":[{"id":"A","op":"session.resource.read","args":{"resourceId":{"input":"doc"},"versionRef":{"input":"rev"}}}],"version":[{"id":"B","op":"session.resource.read","args":{"resourceId":{"input":"doc"},"versionRef":{"input":"rev"}}}]},"join":{"mode":"all","export":{"text":"content.A.text","digest":"version.B.digest"}}}],"return":["text","digest"]}. Join export keys are simple identifiers, returned by name. Append dependent calls inside a branch. session.resource.read yields resourceId,versionRef,format,digest,text. session.member.result takes delegationId and yields result,resultDigest,childRunId,delegationId.',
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
        const proposal = parseSessionPlan(args);
        const { plan } = compileSessionPlan(proposal, parent.binding.tools);
        const id = await host.commandId(parent.tenantId, ctx.sessionId, 'session-plan:' + ctx.key);
        const declared: { call: SessionPlanCall; branch?: string }[] = [];
        for (const step of proposal.steps) {
          if ('op' in step) declared.push({ call: step });
          else
            for (const branch of Object.keys(step.parallel).sort())
              for (const call of step.parallel[branch]!) declared.push({ call, branch });
        }
        const delegation = await owner.delegations.delegate(ctx.scope, ctx.actor, ctx.sessionId, {
          delegationId: id,
          parentRunId: parent.id,
          taskPrompt: proposal.title,
          sessionPlan: { callId: ctx.callId, proposal },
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
              if (
                row.state === 'settled' &&
                (child.status !== 'succeeded' ||
                  !row.resultValid ||
                  !child.output ||
                  executionValueDigest(JSON.parse(child.output)) !==
                    executionValueDigest(row.result))
              )
                throw new Error('session_plan_settlement_mismatch');
              const calls = await host.store.listCalls(child.id);
              if (row.state === 'settled') {
                if (new TextEncoder().encode(child.output!).length > 32768)
                  throw new Error('session_plan_result_too_large');
                await verifyResultSources(owner, ctx, calls);
                await guard();
              }
              const trace = calls.map((call) => {
                const node = (call.input.graphRequest as { nodeId: string }).nodeId;
                const entry = declared[Number(node.slice(2)) - 1]!;
                return {
                  node: entry.call.id,
                  ...(entry.branch ? { branch: entry.branch } : {}),
                  operation: call.capabilityId,
                  callId: call.id,
                  status: call.status,
                  ...(row.state === 'settled' &&
                  call.capabilityId === 'session.member.result' &&
                  call.result
                    ? {
                        memberRunId: call.result.childRunId,
                        memberRole: call.result.memberRole,
                        resultDigest: call.result.resultDigest
                      }
                    : {})
                };
              });
              const status =
                row.state === 'settled'
                  ? 'succeeded'
                  : row.state === 'failed'
                    ? 'failed'
                    : row.state === 'canceled'
                      ? 'cancelled'
                      : 'running';
              const describe = (op: string) =>
                op === 'session.member.result' ? '引用成员结论' : '读取资料';
              const summary = terminal
                ? trace
                    .map((t) =>
                      [
                        t.branch && '分支 ' + t.branch,
                        t.node,
                        describe(t.operation),
                        sessionPlanCallStatusLabel(t.status),
                        t.memberRunId && String(t.memberRole) + ' · Run ' + t.memberRunId
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    )
                    .join('\n')
                : declared
                    .map(({ call, branch }) =>
                      [branch && '分支 ' + branch, call.id, describe(call.op)]
                        .filter(Boolean)
                        .join(' · ')
                    )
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
                    summary: summary || '已提交计划'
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
