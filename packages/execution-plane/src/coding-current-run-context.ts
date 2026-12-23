import { budgetedRunResultView, hasToolResultFailure } from './tool-result-preview.js';
import { toolResultPolicy } from '@keeco/plugins/composition/tool-results';
import { toolEvidenceOwner } from '@keeco/plugins/composition/libraries/evidence/failure-readback';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { currentCapabilityId } from '@keeco/contracts';
import { requireDefaultAgentRuntimeDeepEqual } from '@keeco/agent-runtime/portable';
const isDeepStrictEqual = (left: unknown, right: unknown) =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(left, right);
import { eligibleWorkingSetResults, workingSetStrategy } from '@keeco/agent-context/working-set';
import type { AgentContextStrategy } from '@keeco/agent-context';
import {
  historyContentDigest,
  withoutNativeToolReceipt,
  type AgentReferenceRequest,
  type RunStore,
  type RunToolEvidence,
  type SessionToolEvidence
} from '@keeco/agent-runtime';

// Office aliases have a dedicated revision owner. Protected Session resources,
// readbacks and Harness control calls must keep their own semantics.
const canPreviewRunResult = (tool: string) =>
  toolEvidenceOwner(tool) === 'run' && !/^(office|session|memory|agent|data)\./.test(tool);

const VERSION = 'coding-current-run-v1';
const TOOLS = new Set([
  'workspace.files.list',
  'workspace.files.read',
  'workspace.files.glob',
  'workspace.files.search',
  'git.status',
  'git.diff',
  'git.log',
  'shell.run',
  'shell.wait',
  'project.process.run',
  'project.process.review'
]);
type Runs = Pick<
  RunStore,
  'getRun' | 'readToolEvidence' | 'getWorkingSnapshot' | 'revalidateSessionRun'
>;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (evidence: RunToolEvidence) =>
  historyContentDigest(
    JSON.stringify([evidence.callId, evidence.tool, evidence.arguments, evidence.result])
  );
const sameJson = (left: string, right: string) => {
  try {
    return isDeepStrictEqual(JSON.parse(left), JSON.parse(right));
  } catch {
    return false;
  }
};

function hasToolResultFailureFromEvidence(evidence: RunToolEvidence): boolean {
  try {
    return hasToolResultFailure(JSON.parse(evidence.result.content));
  } catch {
    return false;
  }
}

/** Preserve receipt metadata and failure status; only bulky payload fields leave the view. */
export function codingResultView(evidence: RunToolEvidence): string | null {
  const tool = currentCapabilityId(evidence.tool);
  if (!TOOLS.has(tool) || !evidence.arguments) return null;
  let value: unknown;
  try {
    value = JSON.parse(evidence.result.content);
  } catch {
    return null;
  }
  if (!record(value) || 'historicalEvidence' in value) return null;
  const receipt = structuredClone(value);
  const omitted: string[] = [];
  const shrink = (parent: Record<string, unknown>, key: string, path = key) => {
    const content = parent[key];
    if (typeof content === 'string' && utf8ByteLength(content) > 4096) {
      delete parent[key];
      omitted.push(path);
    } else if (Array.isArray(content) && utf8ByteLength(JSON.stringify(content)) > 4096) {
      delete parent[key];
      omitted.push(path);
    }
  };
  // Explicit output fields only: never infer success or erase version, exit,
  // truncation, conflict, timeout or cancellation evidence from an arbitrary tool.
  if (tool === 'workspace.files.read') shrink(receipt, 'text');
  if (tool === 'workspace.files.list') shrink(receipt, 'entries');
  if (tool === 'workspace.files.glob') shrink(receipt, 'paths');
  if (tool === 'workspace.files.search') {
    shrink(receipt, 'hits');
    if (omitted.includes('hits') && !hasToolResultFailure(value))
      Object.assign(receipt, toolResultPolicy(tool)?.details?.(value)?.fields);
  }
  if (tool === 'git.diff') shrink(receipt, 'patch');
  if (['git.log', 'git.status'].includes(tool)) shrink(receipt, 'entries');
  const shrinkOutput = (result: Record<string, unknown>, prefix = '') => {
    for (const key of ['stdout', 'stderr'])
      if (record(result[key])) shrink(result[key], 'text', `${prefix}${key}.text`);
  };
  shrinkOutput(receipt);
  if (evidence.tool === 'project.process.run') {
    // Local receipts are execution records; managed receipts also retain the
    // command outcome at the top level for existing callers.
    if (record(receipt.result)) shrinkOutput(receipt.result, 'result.');
    if (record(receipt.execution) && record(receipt.execution.result))
      shrinkOutput(receipt.execution.result, 'execution.result.');
  }
  if (evidence.tool === 'project.process.review' && Array.isArray(receipt.executions))
    receipt.executions.forEach((execution: unknown, index: number) => {
      if (record(execution) && record(execution.result))
        shrinkOutput(execution.result, `executions[${index}].result.`);
    });
  if (!omitted.length) return null;
  return JSON.stringify({
    ...receipt,
    historicalEvidence: {
      version: VERSION,
      omitted,
      read: {
        tool: 'agent.result',
        callId: evidence.callId,
        part: 'result',
        expectedDigest: historyContentDigest(evidence.result.content),
        encoding: evidence.result.encoding
      },
      note: 'Historical tool receipt, not current workspace state. Bulky fields remain in the original ledger result; use agent.result to read them. Do not rerun a command to recover its output. Read the current file before editing; retained failures and truncation still apply.'
    }
  });
}

/** Exact source receipts stay in the run ledger. No summary can grant permission or assert success. */
export function codingCurrentRunStrategy(
  runs: Runs,
  readable?: ReadonlySet<string>
): AgentContextStrategy {
  const current = async (request: AgentReferenceRequest) => {
    request.signal?.throwIfAborted();
    const run = await runs.getRun(request.runId);
    if (
      !run ||
      run.status !== 'running' ||
      !request.principal ||
      !run.binding ||
      run.tenantId !== request.scope?.tenantId ||
      run.workspaceId !== request.scope.workspaceId ||
      !isDeepStrictEqual(run.input.principal, request.principal) ||
      !isDeepStrictEqual(run.binding.principal, request.principal) ||
      run.input.sessionContext?.sessionId !== request.sessionId ||
      (run.input.sessionContext && !(await runs.revalidateSessionRun?.(run.id))?.ok)
    )
      throw new Error('coding_context_unauthorized');
    request.signal?.throwIfAborted();
    return run;
  };
  const settled = async (runId: string) => {
    const snapshot = await runs.getWorkingSnapshot?.(runId);
    return (
      snapshot?.run.id === runId &&
      snapshot.run.status === 'running' &&
      !snapshot.calls.some((call) => ['pending', 'running', 'unknown'].includes(call.status))
    );
  };
  return {
    id: VERSION,
    version: VERSION,
    requiredTools: ['agent.result'],
    async project(request) {
      if (!runs.readToolEvidence) return [];
      const schema = request.tools?.find((tool) => tool.id === 'agent.result')?.inputSchema;
      if (!record(schema) || !record(schema.properties)) return [];
      const properties = schema.properties;
      if (
        !record(properties.callId) ||
        properties.callId.type !== 'string' ||
        !record(properties.expectedDigest) ||
        properties.expectedDigest.type !== 'string' ||
        !record(properties.part) ||
        !Array.isArray(properties.part.enum) ||
        !properties.part.enum.includes('result')
      )
        return [];
      const eligible = eligibleWorkingSetResults(request.transcript, 2, request.toolResultBudget);
      const calls = new Map(
        request.transcript.flatMap((entry) => entry.toolCalls ?? []).map((call) => [call.id, call])
      );
      const candidates = [...eligible].filter((index) => {
        const result = request.transcript[index]!;
        const name = calls.get(result.toolCallId!)?.name;
        return (
          name !== undefined &&
          (!readable || readable.has(name)) &&
          (TOOLS.has(currentCapabilityId(name)) ||
            (request.toolResultBudget && canPreviewRunResult(name))) &&
          utf8ByteLength(result.content) >= 2048 &&
          !result.contentParts?.length &&
          !request.historicalEvidence?.some((evidence) => evidence.toolCallId === result.toolCallId)
        );
      });
      if (!candidates.length) return [];
      const run = await current(request);
      if (!(await settled(run.id))) return [];
      const replacements: Awaited<ReturnType<AgentContextStrategy['project']>>[number][] = [];
      for (const index of candidates) {
        request.signal?.throwIfAborted();
        const result = request.transcript[index]!;
        const call = calls.get(result.toolCallId!)!;
        let evidence: RunToolEvidence | null;
        try {
          evidence = await runs.readToolEvidence(run.id, call.id);
        } catch (error) {
          if (error instanceof Error && error.message === 'tool_result_ambiguous') continue;
          throw error;
        }
        const receiptContent = evidence
          ? withoutNativeToolReceipt(evidence, call.id, result.content)
          : result.content;
        if (
          !evidence?.arguments ||
          evidence.tool !== call.name ||
          !(evidence.arguments.encoding === 'recorded-json'
            ? evidence.arguments.content === call.arguments
            : sameJson(evidence.arguments.content, call.arguments)) ||
          !(evidence.result.encoding === 'text'
            ? evidence.result.content === result.content
            : sameJson(evidence.result.content, receiptContent))
        )
          continue;
        if (request.toolResultBudget && hasToolResultFailureFromEvidence(evidence)) continue;
        let content = codingResultView(evidence);
        if (
          request.toolResultBudget &&
          canPreviewRunResult(evidence.tool) &&
          (!content || utf8ByteLength(result.content) > request.toolResultBudget.maxInlineBytes)
        )
          content = budgetedRunResultView(evidence) ?? content;
        if (!content || utf8ByteLength(content) >= utf8ByteLength(result.content)) continue;
        const source: SessionToolEvidence = {
          reference: evidence.callId,
          callId: evidence.callId,
          runId: run.id,
          tool: evidence.tool,
          toolCallId: call.id,
          arguments: call.arguments,
          content: result.content,
          digest: historyContentDigest(evidence.result.content)
        };
        replacements.push({
          toolCallId: call.id,
          expectedContent: result.content,
          content,
          source: { evidence: source, digest: digest(evidence) }
        });
      }
      return replacements;
    },
    async validate(request, adoption) {
      const run = await current(request);
      for (const entry of adoption.entries) {
        request.signal?.throwIfAborted();
        const evidence = await runs.readToolEvidence?.(run.id, entry.reference);
        if (
          !evidence ||
          (readable && !readable.has(evidence.tool)) ||
          entry.reference !== evidence.callId ||
          digest(evidence) !== entry.sourceDigest ||
          historyContentDigest(evidence.result.content) !== entry.digest ||
          entry.projection
        )
          throw new Error('coding_context_evidence_changed');
        const views = [
          codingResultView(evidence),
          canPreviewRunResult(evidence.tool) ? budgetedRunResultView(evidence) : null
        ];
        if (
          !views.some(
            (content) => content !== null && historyContentDigest(content) === entry.projectedDigest
          )
        )
          throw new Error('coding_context_projection_changed');
      }
      if (!(await settled(run.id))) throw new Error('coding_context_unsettled');
      await current(request);
    }
  };
}

export const automaticCodingContextStrategy = (
  runs: Runs,
  domains: readonly AgentContextStrategy[] = [],
  readable?: ReadonlySet<string>
): AgentContextStrategy =>
  workingSetStrategy([codingCurrentRunStrategy(runs, readable), ...domains], {
    id: 'automatic-history-v1'
  });
