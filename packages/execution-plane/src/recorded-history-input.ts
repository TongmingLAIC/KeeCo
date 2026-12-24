import { isDeepStrictEqual } from 'node:util';
import type { AgentInputGuard } from '@keeco/agent-context';
import {
  sessionToolEvidence,
  withoutNativeToolReceipt,
  type AgentInputRequest,
  type DriverTranscriptToolCall,
  type RunHistoryScope,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import type { RecordedResultOwner } from '@keeco/kernel-api';
import {
  authorizeSessionEvidenceCopy,
  type SessionEvidenceLineagePorts
} from './memory-evidence-lineage.js';
import { isRecordedReadback } from './recorded-results.js';
import type { RunEvidenceAuthorizer } from './run-evidence.js';
import type { SessionEvidenceReader } from './session-evidence.js';
import { budgetedRunResultView, canPreviewResult } from './tool-result-preview.js';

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

/** Only notices and summaries can carry sealed sources. A projection never
 * authorizes a source read; those checks require the complete live binding. */
async function readHistoryRun(
  runs: Pick<RunStore, 'getRun' | 'getRunHistoryScope'>,
  request: AgentInputRequest,
  mismatch: string,
  requireFull = false
) {
  request.signal?.throwIfAborted();
  if (!request.sessionId) return null;
  function checked<T extends RunHistoryScope>(run: T | null) {
    request.signal?.throwIfAborted();
    if (
      !run?.input.principal ||
      run.status !== 'running' ||
      run.barrier?.active ||
      run.id !== request.runId ||
      run.tenantId !== request.scope?.tenantId ||
      run.workspaceId !== request.scope?.workspaceId ||
      !isDeepStrictEqual(run.input.principal, request.principal) ||
      !isDeepStrictEqual(run.binding?.principal, request.principal) ||
      !isDeepStrictEqual(run.input.context, request.reference) ||
      !run.input.sessionContext ||
      run.input.sessionContext.sessionId !== request.sessionId
    )
      throw new Error(mismatch);
    return { run, session: run.input.sessionContext };
  }
  if (requireFull || !runs.getRunHistoryScope) return checked(await runs.getRun(request.runId));
  const { session } = checked(await runs.getRunHistoryScope(request.runId));
  if (!session.sections.some(({ role }) => role === 'notice' || role === 'summary')) return null;
  const full = checked(await runs.getRun(request.runId));
  if (!isDeepStrictEqual(session, full.session)) throw new Error(mismatch);
  return full;
}

interface CurrentResult {
  readonly call: DriverTranscriptToolCall;
  readonly entry: AgentInputRequest['transcript'][number];
}

/** The results of this run that the model may have received in part. */
function shortenedResults(
  owner: RecordedResultOwner,
  request: AgentInputRequest,
  invalid: () => Error
): CurrentResult[] {
  if (!owner.shortens || request.sessionContinuityVersion !== 1) return [];
  const own = (tool: string | undefined) => tool !== undefined && owner.shortens!(tool);
  const calls = new Map<string, DriverTranscriptToolCall>();
  const seen = new Set<string>();
  return request.transcript.flatMap((entry) => {
    for (const call of entry.toolCalls ?? []) {
      const previous = calls.get(call.id);
      if (
        (entry.role !== 'assistant' && own(call.name)) ||
        (previous && (own(call.name) || own(previous.name)))
      )
        throw invalid();
      calls.set(call.id, call);
    }
    if (entry.role !== 'tool' || entry.isError) return [];
    const call = calls.get(entry.toolCallId ?? '');
    if (!own(call?.name) && !own(entry.toolName)) return [];
    if (
      !call ||
      seen.has(call.id) ||
      (entry.toolName !== undefined && entry.toolName !== call.name)
    )
      throw invalid();
    seen.add(call.id);
    return [{ call, entry }];
  });
}

/** A preview cannot confer access. Verify its exact bytes and reauthorize the full receipt. */
async function validateShortenedResults(
  run: RunRecord,
  results: readonly CurrentResult[],
  runs: Pick<RunStore, 'readToolEvidence'>,
  current: RunEvidenceAuthorizer | undefined,
  invalid: () => Error,
  signal?: AbortSignal
) {
  const parsed = (content: string): unknown => {
    try {
      return JSON.parse(content);
    } catch {
      throw invalid();
    }
  };
  if (run.binding?.sessionContinuityVersion !== 1 || !runs.readToolEvidence) throw invalid();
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
      throw invalid();
    const args = parsed(evidence.arguments.content);
    if (!isDeepStrictEqual(args, parsed(call.arguments))) throw invalid();
    const content = withoutNativeToolReceipt(evidence, call.id, entry.content);
    if (content === evidence.result.content) continue;
    const result = parsed(evidence.result.content);
    if (isDeepStrictEqual(parsed(content), result)) continue;
    if (
      !current ||
      entry.contentParts?.length ||
      !canPreviewResult(call.name, result, { args }) ||
      // A resumed session may have persisted the generic head/tail view before Word previews.
      (budgetedRunResultView(evidence) !== entry.content &&
        budgetedRunResultView(evidence, 'text-only') !== entry.content &&
        budgetedRunResultView(evidence, true) !== entry.content)
    )
      throw invalid();
    await current.authorize(run, evidence, signal);
    signal?.throwIfAborted();
  }
}

/**
 * Before each model call, every earlier result that holds a resource of this owner is proven again:
 * the sealed original, the copies made of it and the summaries drawn from it. Data in a sealed
 * snapshot is no grant, and a result nobody can vouch for is refused.
 */
export function recordedHistoryInputGuard(
  owner: RecordedResultOwner,
  runs: Pick<
    RunStore,
    'getRun' | 'getRunHistoryScope' | 'revalidateSessionRun' | 'readToolEvidence'
  >,
  history: () =>
    | (Pick<SessionEvidenceReader, 'readMany'> &
        Partial<Pick<SessionEvidenceReader, 'readSummarySources'>>)
    | undefined,
  lineage?: SessionEvidenceLineagePorts,
  current?: RunEvidenceAuthorizer
): AgentInputGuard {
  const { kind } = owner;
  const held = (tool: string) => owner.owns(tool) || (owner.mayOwn?.(tool) ?? false);
  const failed = (reason: string) => new Error(`${kind}_history_${reason}`);
  const invalidPreview = () => new Error(`${kind}_current_run_preview_invalid`);
  return {
    id: `keeco.${kind}-history-input`,
    version: '1',
    async validate(request) {
      const shortened = shortenedResults(owner, request, invalidPreview);
      const live = await readHistoryRun(
        runs,
        request,
        `${kind}_history_context_mismatch`,
        shortened.length > 0
      );
      if (shortened.length) {
        if (!live) throw invalidPreview();
        await validateShortenedResults(
          live.run,
          shortened,
          runs,
          current,
          invalidPreview,
          request.signal
        );
      }
      if (!live) return;
      const {
        run,
        session: { sections }
      } = live;
      const summaries = sections.filter((section) => section.role === 'summary');
      const historical = sessionToolEvidence(sections);
      const selected = historical.filter((entry) => held(entry.tool));
      const copies = historical.filter((entry) => isRecordedReadback(entry.tool));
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
          (held(trace.tool) || isRecordedReadback(trace.tool)) &&
          !historical.some(
            (entry) =>
              entry.reference === wrapper.traceReference &&
              entry.runId === trace.runId &&
              entry.callId === trace.callId &&
              entry.tool === trace.tool
          )
        )
          throw failed('evidence_unverifiable');
      }
      if (!selected.length && !copies.length && !summaries.length) return;
      const expected = structuredClone(authority(run));
      if ([...selected, ...copies].some((entry) => entry.runId === run.id))
        throw failed('origin_invalid');
      if (!(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      const reader = history();
      if (!reader) throw failed('source_unavailable');
      const validateSummaries = async () => {
        for (const summary of summaries) {
          if (!reader.readSummarySources) throw failed('source_unavailable');
          // The reader authenticates the original summary item and recursively
          // checks its tool sources. Summary text or a stored digest is not a grant.
          await reader.readSummarySources(
            run,
            summary,
            (tool) => held(tool) || isRecordedReadback(tool),
            request.signal
          );
          if (history() !== reader) throw failed('source_unavailable');
        }
      };
      await validateSummaries();
      for (const copy of copies) {
        if (!lineage || !Object.is(lineage.reader(), reader)) throw failed('source_unavailable');
        // Classify through the original ledger, never the copy's claimed tool.
        // A recognized copy then also proves its own Session item below.
        const decision = await authorizeSessionEvidenceCopy(
          run,
          copy,
          lineage,
          held,
          request.signal
        );
        if (!Object.is(lineage.reader(), reader)) throw failed('source_unavailable');
        if (decision === true) selected.push(copy);
        else if (decision !== 'unsupported') throw failed('source_unavailable');
      }
      const checked = await reader.readMany(
        run,
        selected.map(({ reference, digest }) => ({ reference, digest })),
        request.signal
      );
      if (
        history() !== reader ||
        checked.length !== selected.length ||
        // A result this kind may only hold is left to its actual owner. A denial throws instead.
        checked.some((entry, index) =>
          entry
            ? !isDeepStrictEqual(entry, selected[index])
            : !owner.mayOwn?.(selected[index]!.tool)
        )
      )
        throw failed('source_unavailable');
      // Later source reads must not leave an earlier derived summary authorized
      // only by its initial check. A lone summary has no later source to cross.
      if (summaries.length && (selected.length || copies.length || summaries.length > 1))
        await validateSummaries();
      const latest = await runs.getRun(run.id);
      if (!latest || !isDeepStrictEqual(authority(latest), expected))
        throw failed('context_changed');
      if (!(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      request.signal?.throwIfAborted();
    }
  };
}
