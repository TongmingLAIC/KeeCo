/**
 * Run facts for the scheduler from the RunStore and the run-ledger ports alone:
 * a run of another tenant yields nothing; approvals, skill names and model
 * names come only from their owners, never invented.
 */
import { effectiveApprovalMode, isDriverState, type RunStore } from '@keeco/agent-runtime';
import { adoptedGraphSteerInputIds, hasGraphDriverState } from '@keeco/agent-runtime/graph';
import type { BridgedToolApprovalRecord, RunLedgerPort } from '@keeco/harness';
import {
  EMPTY_SKILL_METADATA,
  describeSessionSkills,
  type NativeApprovalFacts,
  type RunFactsPort,
  type RunFacts,
  type SkillMetadataPort
} from './session-advance.js';

export interface LedgerRunFactsOptions {
  readonly runs: Pick<RunStore, 'getRun' | 'listCalls'>;
  readonly ledger: Pick<RunLedgerPort, 'loadCorrelations' | 'loadRunInputs'>;
  /** Absent ⇒ RunFacts carries no nativeApprovals (no approvals owner wired). */
  readonly approvals?: {
    listApprovals(runId: string): Promise<readonly BridgedToolApprovalRecord[]>;
  } | null;
  /** Absent ⇒ pinned skills render without display names. */
  readonly skills?: SkillMetadataPort | null;
}

/** Map a durable approval row to the scheduler's approval facts (same field
 * names, same status vocabulary — no reinterpretation). */
function toNativeApprovalFacts(record: BridgedToolApprovalRecord): NativeApprovalFacts {
  return {
    callId: record.callId,
    toolName: record.toolName,
    argumentsJson: record.argumentsJson,
    argumentsDigest: record.argumentsDigest,
    ...(record.explanation ? { explanation: record.explanation } : {}),
    ...(record.approvalReason ? { approvalReason: record.approvalReason } : {}),
    status: record.status,
    requestedAt: record.requestedAt,
    decidedAt: record.decidedAt,
    decidedBy: record.decidedBy
  };
}

export function createLedgerRunFactsPort(options: LedgerRunFactsOptions): RunFactsPort {
  const skills = options.skills ?? EMPTY_SKILL_METADATA;
  return {
    async getRun(tenantId: string, runId: string): Promise<RunFacts | null> {
      const run = await options.runs.getRun(runId);
      if (!run || run.tenantId !== tenantId) return null;
      const calls = await options.runs.listCalls(runId);
      return {
        runId: run.id,
        status: run.status,
        executionKind: run.executionKind ?? null,
        ...(isDriverState(run.driverState)
          ? {
              adoptedSteerInputIds: (run.driverState.adoptedSteers ?? []).map(
                (receipt) => receipt.inputId
              )
            }
          : hasGraphDriverState(run.driverState)
            ? { adoptedSteerInputIds: adoptedGraphSteerInputIds(run, calls) }
            : run.executionKind === 'harness'
              ? {
                  adoptedSteerInputIds: (await options.ledger.loadRunInputs(runId))
                    .filter((input) => input.sessionEventSeq !== undefined)
                    .map((input) => input.inputId)
                }
              : {}),
        runRole: run.runRole ?? 'unbound',
        tools: run.binding?.tools ?? [],
        pluginComposition: run.binding?.pluginComposition ?? [],
        enterpriseToolCapabilities: (run.binding?.tools ?? [])
          .filter((tool) => tool.connector?.visibility === 'organization')
          .map((tool) => tool.capability),
        skills: await describeSessionSkills(skills, tenantId, run.binding?.skills ?? []),
        calls,
        nativeCalls: await options.ledger.loadCorrelations(runId),
        approvalMode: effectiveApprovalMode(run) ?? 'on_demand',
        ...(options.approvals
          ? {
              nativeApprovals: (await options.approvals.listApprovals(runId)).map(
                toNativeApprovalFacts
              )
            }
          : {}),
        ...(run.input.sessionContext
          ? {
              sourceInputSeq: run.input.sessionContext.sourceInputSeq,
              answeringInputSeq: run.input.sessionContext.answeringInputSeq,
              ...(run.input.sessionContext.executionOptions?.taskMode
                ? { taskMode: run.input.sessionContext.executionOptions.taskMode }
                : {})
            }
          : {}),
        ...(run.input.principal?.subject.kind === 'user'
          ? { principalUserId: run.input.principal.subject.id }
          : {}),
        ...(run.binding?.model
          ? {
              modelIdentifier: run.binding.model.identifier,
              modelEnterpriseProvided: run.binding.model.enterpriseProvided === true,
              ...(run.binding.model.modelOrigin
                ? { modelOrigin: run.binding.model.modelOrigin }
                : {}),
              modelName:
                run.binding.model.routeProtocol === 'keeco.device-model' &&
                run.binding.model.identifier.endsWith(
                  '/' + encodeURIComponent(run.binding.model.upstreamModelId)
                )
                  ? '企业模型'
                  : run.binding.model.upstreamModelId
            }
          : {}),
        output: run.output,
        failure: run.failure
      };
    }
  };
}
