/**
 * T11 personal-local SQLite RunFactsPort: the same run-facts read the cloud
 * composition performs at its scheduler seam (apps/api app.ts runFactsPort),
 * expressed over the single-owner SQLite ledger instead of a PG pool — one
 * execution lane, two owners, no second authority. Every field mirrors the
 * PG twin statement for statement:
 *
 * - run row via the RunStore (tenant scoping first — never facts across tenants);
 * - `runRole` from the record's session-admission fields (SqliteRunStore
 *   surfaces them; PG reads the column in its own query — same fact);
 * - adopted steer ids from the driver state (legacy driver, graph driver, or
 *   the harness bridged-run inputs with a session event seq);
 * - native calls from the run-ledger port's correlations;
 * - native approvals from the tool-approvals port (status shapes align
 *   one-to-one: pending/approved/rejected/cancelled);
 * - skill display metadata through the neutral SkillMetadataPort (absent ⇒
 *   pins unchanged — honest degradation, never invented names).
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

/** Structural seam over SqliteRunStore + the T09 SQLite ports; no deep
 * package-internal imports, so composition needs only what is already
 * exported once A01 freezes the index additions. */
export interface SqliteRunFactsOptions {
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
    ...(record.approvalReason ? { approvalReason: record.approvalReason } : {}),
    status: record.status,
    requestedAt: record.requestedAt,
    decidedAt: record.decidedAt,
    decidedBy: record.decidedBy
  };
}

export function createSqliteRunFactsPort(options: SqliteRunFactsOptions): RunFactsPort {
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
