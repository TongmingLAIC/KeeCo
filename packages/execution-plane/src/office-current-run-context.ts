import { isCollaborativeOfficeFormat } from '@keeco/office';
import { isDeepStrictEqual } from 'node:util';
import { eligibleWorkingSetResults, exchangeFactPatch } from '@keeco/agent-context/working-set';
import type { AgentContextStrategy } from '@keeco/agent-context';
import {
  historyContentDigest,
  isolatedHistoricalPairIndex,
  renderHistoricalToolFact,
  withoutNativeToolReceipt,
  type AgentReferenceRequest,
  type DriverTranscriptEntry,
  type RunStore,
  type RunToolEvidence,
  type SessionToolEvidence
} from '@keeco/agent-runtime';
import { budgetedRunResultView } from './tool-result-preview.js';
import { officeReceipt, isOfficeCommittedTool } from './office-history-context.js';
import type { RunEvidenceAuthorizer } from './office-run-evidence.js';

const VERSION = 'office-current-run-v1';
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** No partial exchange, reused ID, orphan result or interleaved user input is crossed. */
export function olderSettledToolResults(
  transcript: readonly DriverTranscriptEntry[]
): ReadonlySet<number> {
  return eligibleWorkingSetResults(transcript);
}

function sourceDigest(evidence: RunToolEvidence): string {
  return historyContentDigest(
    JSON.stringify([evidence.callId, evidence.tool, evidence.arguments, evidence.result])
  );
}

function sameJson(left: string, right: string): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(left), JSON.parse(right));
  } catch {
    return false;
  }
}

/** Derived view only. Readback digests refer to the ledger encoding, never invented original bytes. */
export function officeCurrentRunView(
  evidence: RunToolEvidence,
  fact: boolean | 'office-write'
): string | null {
  if (!evidence.arguments) return null;
  let result: unknown;
  try {
    result = JSON.parse(evidence.result.content);
  } catch {
    return null;
  }
  const parsed = officeReceipt({
    tool: evidence.tool,
    arguments: evidence.arguments.content,
    content: JSON.stringify({ outcome: 'succeeded', result })
  });
  if (!parsed) return null;
  const metadata = record(parsed.result.metadata)
    ? { ...parsed.result.metadata }
    : parsed.result.metadata;
  const omitted: string[] = [];
  if (record(metadata))
    for (const key of [
      'inspect',
      'text',
      'blocks',
      'slides',
      'sheets',
      'styles',
      'styleParts',
      'templateProfile',
      'svg',
      'pdf',
      'tables',
      'paragraphs'
    ]) {
      if (key in metadata) {
        delete metadata[key];
        omitted.push(`metadata.${key}`);
      }
    }
  const read = (part: 'arguments' | 'result') => ({
    tool: 'agent.result',
    callId: evidence.callId,
    part,
    expectedDigest: historyContentDigest(evidence[part]!.content),
    encoding: evidence[part]!.encoding
  });
  const receipt = { ...parsed.result, ...(metadata !== undefined ? { metadata } : {}) };
  if (!fact) {
    if (!omitted.length || 'historicalEvidence' in parsed.result) return null;
    return JSON.stringify({
      ...receipt,
      historicalEvidence: {
        version: VERSION,
        omitted,
        read: read('result'),
        note: 'Successful past tool output at this revision, not current document state. Read the source receipt for omitted content; inspect before editing.'
      }
    });
  }
  if (Object.keys(parsed.invocation).some((key) => !['operation', 'arguments'].includes(key)))
    return null;
  const parameters = { ...(parsed.invocation.arguments as Record<string, unknown>) };
  const key = 'commands' in parameters ? 'commands' : 'plan' in parameters ? 'plan' : undefined;
  if (fact === 'office-write') {
    const operation = parsed.invocation.operation;
    const write =
      key === 'commands'
        ? operation === 'transact'
        : key === 'plan' &&
          (operation === 'create' || operation === 'compose' || operation === 'generatepage');
    if (!isCollaborativeOfficeFormat(parsed.result.format) || !write) return null;
  }
  const payload = key ? parameters[key] : undefined;
  if (
    key &&
    (key === 'commands'
      ? !Array.isArray(payload) ||
        !payload.length ||
        payload.some((command) => !record(command) || typeof command.type !== 'string')
      : !record(payload))
  )
    return null;
  if (key) delete parameters[key];
  return JSON.stringify({
    version: VERSION,
    tool: evidence.tool,
    outcome: 'succeeded',
    invocationSummary: {
      operation: parsed.invocation.operation,
      retainedParameters: parameters,
      ...(key
        ? {
            omittedParameter: {
              path: `arguments.${key}`,
              digest: historyContentDigest(JSON.stringify(payload)),
              ...(key === 'commands'
                ? {
                    commandTypes: (payload as Record<string, unknown>[]).map(
                      (command) => command.type
                    )
                  }
                : {})
            }
          }
        : {}),
      readRecordedArguments: read('arguments')
    },
    receipt,
    ...(parsed.resultWrapper
      ? {
          receiptEnvelope: Object.fromEntries(
            Object.entries(parsed.resultWrapper).filter(
              ([key]) => !['value', 'content'].includes(key)
            )
          )
        }
      : {}),
    omittedReceiptFields: omitted,
    readRecordedResult: read('result'),
    note: 'Historical successful execution, not current state or an executable call. Read recorded arguments/result for details; stored-json is ledger JSON, not original provider bytes. Do not repeat this write to recover content. Inspect the document before editing.'
  });
}

/** Opt-in current-Run policy. Earlier Session runs remain complete under this strategy. */
export function officeCurrentRunStrategy(
  runs: Pick<RunStore, 'getRun' | 'readToolEvidence' | 'getWorkingSnapshot'>,
  authorizer: RunEvidenceAuthorizer
): AgentContextStrategy {
  const settled = async (runId: string) => {
    const snapshot = await runs.getWorkingSnapshot?.(runId);
    return (
      snapshot?.run.id === runId &&
      snapshot.run.status === 'running' &&
      !snapshot.calls.some((call) => ['pending', 'running', 'unknown'].includes(call.status))
    );
  };
  const current = async (request: AgentReferenceRequest) => {
    request.signal?.throwIfAborted();
    const run = await runs.getRun(request.runId);
    if (
      !run ||
      run.id !== request.runId ||
      run.status !== 'running' ||
      run.tenantId !== request.scope?.tenantId ||
      run.workspaceId !== request.scope.workspaceId ||
      !isDeepStrictEqual(run.input.principal, request.principal) ||
      run.input.sessionContext?.sessionId !== request.sessionId
    )
      throw new Error('office_current_run_context_mismatch');
    return run;
  };
  return {
    id: VERSION,
    version: VERSION,
    requiredTools: ['agent.result'],
    async project(request) {
      if (!runs.readToolEvidence) return [];
      const schema = request.tools?.find((tool) => tool.id === 'agent.result')?.inputSchema;
      if (!record(schema) || !record(schema.properties)) return [];
      const part = schema.properties.part;
      if (
        !record(part) ||
        !Array.isArray(part.enum) ||
        !part.enum.includes('result') ||
        !record(schema.properties.callId) ||
        schema.properties.callId.type !== 'string' ||
        !record(schema.properties.expectedDigest) ||
        schema.properties.expectedDigest.type !== 'string'
      )
        return [];
      const calls = new Map(
        request.transcript.flatMap((entry) => entry.toolCalls ?? []).map((call) => [call.id, call])
      );
      const older = olderSettledToolResults(request.transcript);
      const candidates = [
        ...eligibleWorkingSetResults(request.transcript, 2, request.toolResultBudget)
      ].filter((index) => {
        const result = request.transcript[index]!;
        const call = calls.get(result.toolCallId!);
        return (
          call &&
          !result.isError &&
          isOfficeCommittedTool(call.name) &&
          !request.historicalEvidence?.some((evidence) => evidence.toolCallId === call.id)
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
        if (
          !evidence?.arguments ||
          evidence.tool !== call.name ||
          !(evidence.arguments.encoding === 'recorded-json'
            ? evidence.arguments.content === call.arguments
            : sameJson(evidence.arguments.content, call.arguments)) ||
          !(evidence.result.encoding === 'text'
            ? evidence.result.content === result.content
            : sameJson(
                evidence.result.content,
                run.executionKind === 'harness'
                  ? withoutNativeToolReceipt(evidence, call.id, result.content)
                  : result.content
              ))
        )
          continue;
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
        const pairIndex = isolatedHistoricalPairIndex(request.transcript, source);
        const domainView = officeCurrentRunView(evidence, false);
        const budgetView = request.toolResultBudget ? budgetedRunResultView(evidence) : null;
        const view =
          budgetView &&
          (!older.has(index) ||
            !domainView ||
            Buffer.byteLength(budgetView) < Buffer.byteLength(domainView))
            ? budgetView
            : domainView;
        const preserveExchange =
          pairIndex < 0 &&
          run.executionKind === 'harness' &&
          request.toolResultBudget?.clearOlderResults;
        const fact =
          older.has(index) &&
          (pairIndex >= 0 || preserveExchange) &&
          part.enum.includes('arguments')
            ? officeCurrentRunView(evidence, preserveExchange ? 'office-write' : true)
            : null;
        const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
        const inline = view && bytes(view) < bytes(result.content) ? view : result.content;
        const rendered = fact && renderHistoricalToolFact(call.id, evidence.callId, fact);
        const useFact =
          !!rendered &&
          (preserveExchange
            ? !!exchangeFactPatch(request.transcript, source, rendered, inline)
            : bytes([{ role: 'assistant', content: rendered }]) <
              bytes([request.transcript[index - 1], { ...result, content: inline }]));
        const content = useFact ? fact : view;
        if (!content || (!useFact && bytes(content) >= bytes(result.content))) continue;
        try {
          await authorizer.authorize(run, evidence, request.signal);
        } catch (error) {
          if (error instanceof Error && error.message === 'office_run_evidence_unsupported')
            continue;
          throw error;
        }
        replacements.push({
          toolCallId: call.id,
          expectedContent: result.content,
          content,
          ...(useFact ? { projection: 'historical-fact' as const } : {}),
          ...(useFact && preserveExchange ? { preserveExchange: true as const } : {}),
          source: { evidence: source, digest: sourceDigest(evidence) }
        });
      }
      return replacements;
    },
    async validate(request, adoption) {
      const run = await current(request);
      if (!(await settled(run.id))) throw new Error('office_current_run_unsettled');
      for (const entry of adoption.entries) {
        const evidence = await runs.readToolEvidence?.(run.id, entry.reference);
        if (
          !evidence ||
          evidence.callId !== entry.reference ||
          sourceDigest(evidence) !== entry.sourceDigest ||
          historyContentDigest(evidence.result.content) !== entry.digest
        )
          throw new Error('office_current_run_evidence_changed');
        await authorizer.authorize(run, evidence, request.signal);
        const view = officeCurrentRunView(evidence, entry.projection === 'historical-fact');
        const content =
          view && entry.projection === 'historical-fact'
            ? renderHistoricalToolFact(entry.toolCallId, entry.reference, view)
            : view;
        const matches = (candidate: string | null) =>
          candidate !== null && historyContentDigest(candidate) === entry.projectedDigest;
        if (
          !matches(content) &&
          (entry.projection ||
            (!matches(budgetedRunResultView(evidence)) &&
              !matches(budgetedRunResultView(evidence, 'text-only'))))
        )
          throw new Error('office_current_run_projection_changed');
      }
      if (!(await settled(run.id))) throw new Error('office_current_run_unsettled');
    }
  };
}
