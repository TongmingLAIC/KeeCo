import { readDomainHistoryRun } from './domain-history-evidence.js';
import type { AgentInputGuard } from '@keeco/agent-context';
import {
  sectionsWithoutWithheld,
  sessionToolEvidence,
  withoutNativeToolReceipt,
  type AgentInputRequest,
  type DriverTranscriptToolCall,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import {
  canPreviewOfficeResult,
  isOfficeHistoryTool,
  isOfficePreviewTool
} from '@keeco/plugins/composition/libraries/documents/host/history-tools';
import { budgetedRunResultView } from './tool-result-preview.js';
import type { RunEvidenceAuthorizer } from './run-evidence.js';
import { isDeepStrictEqual } from 'node:util';
import {
  authorizeSessionEvidenceCopy,
  type SessionEvidenceLineagePorts
} from './memory-evidence-lineage.js';
import type { SessionEvidenceReader } from './session-evidence.js';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const authority = (run: RunRecord) => ({
  id: run.id,
  tenantId: run.tenantId,
  workspaceId: run.workspaceId,
  status: run.status,
  binding: run.binding,
  principal: run.input.principal,
  session: run.input.sessionContext,
  reference: run.input.context,
  executionKind: run.executionKind,
  leaseGeneration: run.leaseGeneration,
  barrier: run.barrier
});

const invalidPreview = () => new Error('office_current_run_preview_invalid');

function recordedJson(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    throw invalidPreview();
  }
}

function visibleOfficeResults(request: AgentInputRequest) {
  if (request.sessionContinuityVersion !== 1) return [];
  const calls = new Map<string, DriverTranscriptToolCall>();
  const seen = new Set<string>();
  return request.transcript.flatMap((entry) => {
    for (const call of entry.toolCalls ?? []) {
      const previous = calls.get(call.id);
      if (
        (entry.role !== 'assistant' && isOfficePreviewTool(call.name)) ||
        (previous && (isOfficePreviewTool(call.name) || isOfficePreviewTool(previous.name)))
      )
        throw invalidPreview();
      calls.set(call.id, call);
    }
    if (entry.role !== 'tool' || entry.isError) return [];
    const call = calls.get(entry.toolCallId ?? '');
    if (!isOfficePreviewTool(call?.name) && !isOfficePreviewTool(entry.toolName)) return [];
    if (
      !call ||
      seen.has(call.id) ||
      (entry.toolName !== undefined && entry.toolName !== call.name)
    )
      throw invalidPreview();
    seen.add(call.id);
    return [{ call, entry }];
  });
}

/** A preview cannot confer access. Verify its exact bytes and reauthorize the full receipt. */
async function validateCurrentOfficeResults(
  run: RunRecord,
  results: ReturnType<typeof visibleOfficeResults>,
  runs: Pick<RunStore, 'readToolEvidence'>,
  owner: RunEvidenceAuthorizer | undefined,
  signal?: AbortSignal
) {
  if (run.binding?.sessionContinuityVersion !== 1 || !runs.readToolEvidence) throw invalidPreview();
  for (const { call, entry } of results) {
    signal?.throwIfAborted();
    const evidence = await runs.readToolEvidence(run.id, call.id);
    if (
      !evidence?.arguments ||
      evidence.tool !== call.name ||
      evidence.callId !== `tool:${call.id}` ||
      evidence.result.encoding !== 'stored-json' ||
      (evidence.arguments.encoding === 'recorded-json' &&
        evidence.arguments.content !== call.arguments)
    )
      throw invalidPreview();
    const args = recordedJson(evidence.arguments.content);
    if (!isDeepStrictEqual(args, recordedJson(call.arguments))) throw invalidPreview();
    const content = withoutNativeToolReceipt(evidence, call.id, entry.content);
    if (content === evidence.result.content) continue;
    const result = recordedJson(evidence.result.content);
    if (isDeepStrictEqual(recordedJson(content), result)) continue;
    if (
      !owner ||
      entry.contentParts?.length ||
      !canPreviewOfficeResult(call.name, args, result) ||
      // A resumed session may have persisted the generic head/tail view before Word previews.
      (budgetedRunResultView(evidence) !== entry.content &&
        budgetedRunResultView(evidence, 'text-only') !== entry.content &&
        budgetedRunResultView(evidence, true) !== entry.content)
    )
      throw invalidPreview();
    await owner.authorize(run, evidence, signal);
    signal?.throwIfAborted();
  }
}

export function officeHistoryInputGuard(
  runs: Pick<
    RunStore,
    'getRun' | 'getRunHistoryScope' | 'revalidateSessionRun' | 'readToolEvidence'
  >,
  history: () =>
    | (Pick<SessionEvidenceReader, 'readMany'> &
        Partial<Pick<SessionEvidenceReader, 'readSummarySources'>>)
    | undefined,
  lineage?: SessionEvidenceLineagePorts,
  currentOwner?: RunEvidenceAuthorizer
): AgentInputGuard {
  return {
    id: 'keeco.office-history-input',
    version: '1',
    async validate(request) {
      const currentResults = visibleOfficeResults(request);
      const live = await readDomainHistoryRun(
        runs,
        request,
        'office_history_context_mismatch',
        currentResults.length > 0
      );
      if (currentResults.length) {
        if (!live) throw invalidPreview();
        await validateCurrentOfficeResults(
          live.run,
          currentResults,
          runs,
          currentOwner,
          request.signal
        );
      }
      if (!live) return;
      const { run, session } = live;
      const sections = sectionsWithoutWithheld(session.sections, request.withheldHistory);
      const summaries = sections.filter((section) => section.role === 'summary');
      const historical = sessionToolEvidence(sections);
      const selected = historical.filter((entry) => isOfficeHistoryTool(entry.tool));
      const copies = historical.filter((entry) =>
        ['agent.result', 'session.evidence.read'].includes(entry.tool)
      );
      // A known incomplete receipt cannot fall back to unvalidated notice text.
      // Human input is never interpreted as a receipt or a permission grant.
      for (const section of sections) {
        if (section.role !== 'notice') continue;
        let wrapper: unknown, trace: unknown;
        try {
          wrapper = JSON.parse(section.text);
          if (record(wrapper))
            trace = typeof wrapper.trace === 'string' ? JSON.parse(wrapper.trace) : wrapper.trace;
        } catch {
          continue;
        }
        if (
          record(wrapper) &&
          record(trace) &&
          typeof trace.tool === 'string' &&
          (isOfficeHistoryTool(trace.tool) ||
            ['agent.result', 'session.evidence.read'].includes(trace.tool)) &&
          !historical.some(
            (entry) =>
              entry.reference === wrapper.traceReference &&
              entry.runId === trace.runId &&
              entry.callId === trace.callId &&
              entry.tool === trace.tool
          )
        )
          throw new Error('office_history_evidence_unverifiable');
      }
      if (!selected.length && !copies.length && !summaries.length) return;
      const expected = structuredClone(authority(run));
      if ([...selected, ...copies].some((entry) => entry.runId === run.id))
        throw new Error('office_history_origin_invalid');
      if (!(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      const reader = history();
      if (!reader) throw new Error('office_history_source_unavailable');
      const validateSummaries = async () => {
        for (const summary of summaries) {
          if (!reader.readSummarySources) throw new Error('office_history_source_unavailable');
          // The reader authenticates the original summary item and recursively
          // checks its tool sources. Summary text or a stored digest is not a grant.
          await reader.readSummarySources(
            run,
            summary,
            (tool) =>
              isOfficeHistoryTool(tool) || ['agent.result', 'session.evidence.read'].includes(tool),
            request.signal
          );
          if (history() !== reader) throw new Error('office_history_source_unavailable');
        }
      };
      await validateSummaries();
      for (const copy of copies) {
        if (!lineage || !Object.is(lineage.reader(), reader))
          throw new Error('office_history_source_unavailable');
        // Classify through the original ledger, never the copy's claimed tool.
        // A recognized Office copy then also proves its own Session item below.
        const decision = await authorizeSessionEvidenceCopy(
          run,
          copy,
          lineage,
          isOfficeHistoryTool,
          request.signal
        );
        if (!Object.is(lineage.reader(), reader))
          throw new Error('office_history_source_unavailable');
        if (decision === true) selected.push(copy);
        else if (decision !== 'unsupported') throw new Error('office_history_source_unavailable');
      }
      const checked = await reader.readMany(
        run,
        selected.map(({ reference, digest }) => ({ reference, digest })),
        request.signal
      );
      if (
        history() !== reader ||
        checked.length !== selected.length ||
        checked.some((entry, index) => !entry || !isDeepStrictEqual(entry, selected[index]))
      )
        throw new Error('office_history_source_unavailable');
      // Later source reads must not leave an earlier derived summary authorized
      // only by its initial check. A lone summary has no later source to cross.
      if (summaries.length && (selected.length || copies.length || summaries.length > 1))
        await validateSummaries();
      const current = await runs.getRun(run.id);
      if (!current || !isDeepStrictEqual(authority(current), expected))
        throw new Error('office_history_context_changed');
      if (!(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      request.signal?.throwIfAborted();
    }
  };
}
