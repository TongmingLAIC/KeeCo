import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import { toolFailureGuidance } from '@keeco/harness/runtime/tools';
import type { AgentInputGuard } from '@keeco/agent-context';
import {
  nativeToolReceiptLocator,
  readRunScope,
  sectionsWithoutWithheld,
  sessionToolEvidence,
  type RunStore,
  type RunToolEvidence
} from '@keeco/agent-runtime/portable';
import { parseResourceMemoryMaterials } from '@keeco/memory/portable';
import {
  recordedEvidenceParameters,
  runEvidencePage
} from '@keeco/plugins/composition/evidence-page';
import { validateAgentResultIndex } from '@keeco/plugins/composition/libraries/evidence/result-index';
import { toolFailureReadbackSupported } from '@keeco/plugins/composition/libraries/evidence/failure-readback';
import {
  readAgentMemory,
  type AgentMemorySource,
  type AgentMemoryContexts
} from '@keeco/plugins/composition/libraries/memory-source';
import { coreMemoryRunEvidenceAuthorizer } from './core-memory-evidence.js';
import { isRunResultView } from './tool-result-preview.js';
import type { RecordedResultAuthority } from './recorded-results.js';
import type { SessionEvidenceReader } from './session-evidence.js';
import { memoryHistoryValue, validateMemorySessionCopy } from './memory-evidence-lineage.js';

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const sameJson = (left: string, right: string) => {
  try {
    return isDeepStrictEqual(JSON.parse(left), JSON.parse(right));
  } catch {
    return false;
  }
};
/** The host records unparseable model arguments as the raw string and omitted ones as `{}`. */
const sameArguments = (recorded: string, declared: string) => {
  let value: unknown = {};
  if (declared) {
    try {
      value = JSON.parse(declared);
    } catch {
      value = declared;
    }
  }
  try {
    return isDeepStrictEqual(JSON.parse(recorded), value);
  } catch {
    return false;
  }
};
const parseEvidence = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('core_memory_input_evidence_invalid');
  }
};
/** The harness writes this exact receipt when a disposal stops a batch before a call dispatches.
 * It carries no tool output, so it needs no ledger evidence; any other result still does. */
const ABORTED_BEFORE_DISPATCH_TEXT = 'Error: tool call aborted before dispatch';
const ABORTED_BEFORE_DISPATCH_MESSAGE = 'tool call aborted before dispatch';
const ABORTED_BEFORE_DISPATCH_TEXT_ZH = 'Error: 工具调用在派发前已中止';
const ABORTED_BEFORE_DISPATCH_MESSAGE_ZH = '工具调用在派发前已中止';
const abortedText = (value: unknown) =>
  value === ABORTED_BEFORE_DISPATCH_TEXT || value === ABORTED_BEFORE_DISPATCH_TEXT_ZH;
const abortedMessage = (value: unknown) =>
  value === ABORTED_BEFORE_DISPATCH_MESSAGE || value === ABORTED_BEFORE_DISPATCH_MESSAGE_ZH;
const isAbortedBeforeDispatch = (content: string) => {
  if (abortedText(content)) return true;
  try {
    const value: unknown = JSON.parse(content);
    if (!object(value) || value.isError !== true || !object(value.error)) return false;
    const info = value.error.info;
    return (
      abortedMessage(value.error.message) &&
      object(info) &&
      info.name === 'AbortError' &&
      info.code === 'ABORTED_BEFORE_DISPATCH' &&
      Array.isArray(value.content) &&
      value.content.length === 1 &&
      object(value.content[0]) &&
      value.content[0].type === 'text' &&
      abortedText(value.content[0].text)
    );
  } catch {
    return false;
  }
};

/** Recorded memory is judged by the memory's own history rule, or by still being what it reads now. */
export function coreMemoryHistoryAuthority(
  memory: () => AgentMemorySource | null
): RecordedResultAuthority['history'] {
  return async (run, evidence, signal) => {
    signal?.throwIfAborted();
    const owner = memory();
    if (!owner) throw new Error('core_memory_evidence_unavailable');
    const current = await readAgentMemory(owner, {
      runId: run.id,
      principal: run.input.principal ?? null,
      scope: run,
      ...(signal ? { signal } : {}),
      ...(run.input.sessionContext ? { sessionId: run.input.sessionContext.sessionId } : {})
    });
    const results: (boolean | 'unsupported')[] = [];
    for (const entry of evidence) {
      try {
        const value = memoryHistoryValue(entry.content);
        if (Object.keys(value).length !== 1 || typeof value.text !== 'string') {
          results.push('unsupported');
          continue;
        }
        const previous =
          value.text === '' ? null : parseResourceMemoryMaterials(JSON.parse(value.text));
        results.push(
          owner.authorizeHistory
            ? await owner.authorizeHistory(
                {
                  runId: run.id,
                  tenantId: run.tenantId,
                  userId: run.input.principal!.subject.id,
                  sessionId: run.input.sessionContext?.sessionId ?? null,
                  ...(run.input.principal?.delegatedBy ? { delegated: true } : {}),
                  ...(signal ? { signal } : {})
                },
                previous
              )
            : isDeepStrictEqual(previous, current === null ? null : JSON.parse(current))
        );
      } catch {
        results.push('unsupported');
      }
    }
    return results;
  };
}

/** Full and projected model views share this domain check; no text scanning or rewriting. */
export function coreMemoryInputGuard(
  runs: Pick<
    RunStore,
    | 'getRun'
    | 'getRunAuthority'
    | 'getRunScope'
    | 'getHistorySource'
    | 'readToolEvidence'
    | 'readNativeToolEvidenceBatch'
    | 'readNativeToolFailure'
    | 'revalidateSessionRun'
    | 'listCalls'
  >,
  memory: () => AgentMemorySource | null,
  history: () =>
    | (Pick<SessionEvidenceReader, 'readMany'> &
        Partial<Pick<SessionEvidenceReader, 'readCallResult'>>)
    | undefined,
  contexts?: AgentMemoryContexts
): AgentInputGuard {
  return {
    id: 'keeco.core-memory-input',
    version: '1',
    async validate(request) {
      const protectedTools = new Set(['memory.read', 'agent.result', 'session.evidence.read']);
      const calls = request.transcript.flatMap((entry) => entry.toolCalls ?? []);
      const byId = new Map<string, (typeof calls)[number] | null>();
      const protectedIds = new Set<string>();
      for (const call of calls) {
        byId.set(call.id, byId.has(call.id) ? null : call);
        if (protectedTools.has(call.name)) protectedIds.add(call.id);
      }
      const candidates = request.transcript.filter(
        (entry) =>
          entry.role === 'tool' &&
          (protectedTools.has(entry.toolName ?? '') || protectedIds.has(entry.toolCallId ?? ''))
      );
      if (!candidates.length && !request.sessionId) return;
      request.signal?.throwIfAborted();
      const indexHint = (result: (typeof candidates)[number]) => {
        const call = result.toolCallId && byId.get(result.toolCallId);
        if (
          !call ||
          call.name !== 'agent.result' ||
          (result.toolName !== undefined && result.toolName !== call.name)
        )
          return false;
        try {
          const args = JSON.parse(call.arguments) as unknown;
          return object(args) && args.part === 'index';
        } catch {
          return false;
        }
      };
      // Hints choose a read shape only. A notice can require a source callback
      // even when no tool results appear in the current transcript.
      const readRun = async () => {
        if (runs.getRunAuthority && candidates.every(indexHint)) {
          const snapshot = await runs.getRunAuthority(request.runId);
          if (!snapshot?.bindingProof) return null;
          if (!snapshot.input.sessionContext?.sections.some(({ role }) => role === 'notice'))
            return snapshot;
        }
        return runs.getRun(request.runId);
      };
      const run = await readRun();
      if (
        !run ||
        run.id !== request.runId ||
        run.status !== 'running' ||
        !isDeepStrictEqual(run.input.principal, request.principal) ||
        !isDeepStrictEqual(run.binding?.principal, request.principal) ||
        run.tenantId !== request.scope?.tenantId ||
        run.workspaceId !== request.scope?.workspaceId ||
        run.input.sessionContext?.sessionId !== request.sessionId ||
        !isDeepStrictEqual(run.input.context, request.reference)
      )
        throw new Error('core_memory_input_context_mismatch');
      const sourceRun = () => {
        if ('bindingProof' in run) throw new Error('core_memory_input_context_changed');
        return run;
      };
      const sections = sectionsWithoutWithheld(
        run.input.sessionContext?.sections ?? [],
        request.withheldHistory
      );
      const historical = sessionToolEvidence(sections);
      // A known memory trace must not fall through to opaque user text when
      // the Session decoder cannot prove a complete call/result pair.
      for (const section of sections) {
        if (section.role !== 'notice') continue;
        let wrapper: unknown;
        let trace: unknown;
        try {
          wrapper = JSON.parse(section.text);
          if (object(wrapper))
            trace = typeof wrapper.trace === 'string' ? JSON.parse(wrapper.trace) : wrapper.trace;
        } catch {
          continue;
        }
        if (
          object(wrapper) &&
          object(trace) &&
          protectedTools.has(String(trace.tool)) &&
          !historical.some(
            (entry) => entry.reference === wrapper.traceReference && entry.tool === trace.tool
          )
        )
          throw new Error('core_memory_input_history_unverifiable');
      }
      const authority = (value: typeof run) => ({
        id: value.id,
        tenantId: value.tenantId,
        workspaceId: value.workspaceId,
        status: value.status,
        binding: value.binding,
        ...('bindingProof' in value && { bindingProof: value.bindingProof }),
        principal: value.input.principal,
        session: value.input.sessionContext,
        reference: value.input.context,
        executionKind: value.executionKind,
        leaseGeneration: value.leaseGeneration
      });
      const expectedAuthority = structuredClone(authority(run));
      if (run.input.sessionContext && !(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      // Native carries Session history in a user data section. Its sealed
      // sources also constrain later derived messages even without top-level
      // tool pairs. Check the whole adopted Session memory set as one batch.
      const historicalMemory = historical.filter((entry) => entry.tool === 'memory.read');
      if (historicalMemory.length) {
        const reader = history();
        if (!reader) throw new Error('core_memory_input_history_unavailable');
        const checked = await reader.readMany(
          sourceRun(),
          historicalMemory.map(({ reference, digest }) => ({ reference, digest })),
          request.signal
        );
        if (
          checked.length !== historicalMemory.length ||
          checked.some(
            (entry, index) => !entry || !isDeepStrictEqual(entry, historicalMemory[index])
          )
        )
          throw new Error('core_memory_input_history_unavailable');
      }
      // Apply the same boundary to copies inside the native history container.
      for (const previous of historical.filter((entry) =>
        ['agent.result', 'session.evidence.read'].includes(entry.tool)
      )) {
        request.signal?.throwIfAborted();
        const parameters = parseEvidence(previous.arguments);
        if (previous.tool === 'agent.result' && object(parameters)) {
          const copy = memoryHistoryValue(previous.content);
          if (copy.historical === true) {
            const origin = await (runs.getHistorySource
              ? runs.getHistorySource(previous.runId)
              : runs.getRun(previous.runId));
            const checked =
              origin &&
              (await history()?.readCallResult?.(
                origin,
                recordedEvidenceParameters(parameters, copy),
                request.signal,
                sourceRun()
              ));
            if (!checked || !isDeepStrictEqual(checked, copy))
              throw new Error('core_memory_input_historical_copy_unsupported');
            continue;
          }
        }
        if (previous.tool === 'agent.result' && object(parameters) && parameters.part === 'index') {
          validateAgentResultIndex(parameters, memoryHistoryValue(previous.content));
          const checked = await history()?.readMany(
            sourceRun(),
            [{ reference: previous.reference, digest: previous.digest }],
            request.signal
          );
          if (checked?.length !== 1 || !isDeepStrictEqual(checked[0], previous))
            throw new Error('core_memory_input_history_unavailable');
          continue;
        }
        let sourceTool: string | undefined;
        if (
          previous.tool === 'agent.result' &&
          object(parameters) &&
          typeof parameters.callId === 'string'
        ) {
          const copy = memoryHistoryValue(previous.content);
          const canonicalId = typeof copy.callId === 'string' ? copy.callId : null;
          const currentTool = canonicalId
            ? (parameters.part === 'failure'
                ? await runs.readNativeToolFailure?.(previous.runId, canonicalId)
                : await runs.readToolEvidence?.(previous.runId, canonicalId)
              )?.tool
            : undefined;
          sourceTool = protectedTools.has(String(copy.tool)) ? String(copy.tool) : currentTool;
        }
        if (previous.tool === 'session.evidence.read' && object(parameters)) {
          const origin = await readRunScope(runs, previous.runId);
          sourceTool =
            origin?.input.sessionContext &&
            sessionToolEvidence(origin.input.sessionContext.sections).find(
              (entry) =>
                entry.reference === parameters.reference && entry.digest === parameters.digest
            )?.tool;
        }
        if (!sourceTool) throw new Error('core_memory_input_historical_copy_unsupported');
        if (protectedTools.has(sourceTool)) {
          const reader = history();
          const checked = await reader?.readMany(
            sourceRun(),
            [{ reference: previous.reference, digest: previous.digest }],
            request.signal
          );
          if (!checked?.[0] || !isDeepStrictEqual(checked[0], previous))
            throw new Error('core_memory_input_history_unavailable');
        }
      }
      const canonical = async (callId: string) => {
        request.signal?.throwIfAborted();
        if (!runs.readToolEvidence) throw new Error('core_memory_input_ledger_unavailable');
        return runs.readToolEvidence(run.id, callId);
      };
      const authorizeCurrent = async (evidence: RunToolEvidence) => {
        const owner = memory();
        if (!owner) throw new Error('core_memory_evidence_unavailable');
        await coreMemoryRunEvidenceAuthorizer(owner, runs, contexts, true).authorize(
          sourceRun(),
          evidence,
          request.signal
        );
      };
      const verifyPair = (
        call: (typeof calls)[number],
        result: (typeof candidates)[number],
        evidence: RunToolEvidence
      ) => {
        const locator =
          evidence.tool === 'memory.read' &&
          evidence.result.encoding === 'stored-json' &&
          evidence.callId === 'tool:' + call.id
            ? nativeToolReceiptLocator(call.id)
            : null;
        const receiptContent =
          locator && result.content.endsWith(locator)
            ? result.content.slice(0, -locator.length)
            : result.content;
        if (
          evidence.tool !== call.name ||
          !evidence.arguments ||
          !(evidence.arguments.encoding === 'recorded-json'
            ? evidence.arguments.content === call.arguments
            : sameArguments(evidence.arguments.content, call.arguments)) ||
          !(evidence.result.encoding === 'text'
            ? evidence.result.content === receiptContent
            : sameJson(evidence.result.content, receiptContent) ||
              (locator &&
                sourceRun().binding?.sessionContinuityVersion === 1 &&
                isRunResultView(evidence, (view) => view === result.content)))
        )
          throw new Error('core_memory_input_evidence_mismatch');
        return evidence.arguments.content;
      };

      // Only adjacent index pages have no owner callback between receipt checks.
      // A transcript hint chooses the lookup, never the proof of what was recorded.
      const isCurrentIndex = (result: (typeof candidates)[number]) =>
        indexHint(result) && !historical.some((entry) => entry.toolCallId === result.toolCallId);
      let singleUntil = 0;
      for (let i = 0; i < candidates.length; i++) {
        const result = candidates[i]!;
        const call = result.toolCallId && byId.get(result.toolCallId);
        if (!call || (result.toolName !== undefined && result.toolName !== call.name))
          throw new Error('core_memory_input_pair_invalid');
        if (runs.readNativeToolEvidenceBatch && i >= singleUntil && isCurrentIndex(result)) {
          let end = i + 1;
          while (end < candidates.length && end - i < 32 && isCurrentIndex(candidates[end]!)) end++;
          if (end > i + 1) {
            const ids = candidates.slice(i, end).map((entry) => entry.toolCallId!);
            request.signal?.throwIfAborted();
            const batch = await runs.readNativeToolEvidenceBatch(run.id, ids);
            if (batch && batch.length === ids.length) {
              for (const [j, entry] of batch.entries()) {
                const id = ids[j]!;
                if (entry.callId !== id && entry.callId !== 'tool:' + id)
                  throw new Error('core_memory_input_evidence_mismatch');
                const args = verifyPair(byId.get(id)!, candidates[i + j]!, entry);
                validateAgentResultIndex(parseEvidence(args), parseEvidence(entry.result.content));
              }
              request.signal?.throwIfAborted();
              const current = await runs.readNativeToolEvidenceBatch(
                run.id,
                batch.map((entry) => entry.callId)
              );
              if (!isDeepStrictEqual(current, batch))
                throw new Error('core_memory_input_evidence_changed');
              i = end - 1;
              continue;
            }
            singleUntil = end;
          }
        }
        const previous = historical.filter((entry) => entry.toolCallId === call.id);
        if (previous.length) {
          if (
            previous.length !== 1 ||
            previous[0]!.tool !== call.name ||
            previous[0]!.arguments !== call.arguments ||
            previous[0]!.content !== result.content
          )
            throw new Error('core_memory_input_history_mismatch');
          continue;
        }
        const evidence = await canonical(call.id);
        if (!evidence) {
          const failure = await runs.readNativeToolFailure?.(run.id, call.id);
          const guidance = toolFailureGuidance(failure?.failureInfo);
          if (
            failure?.tool === call.name &&
            failure.arguments &&
            sameArguments(failure.arguments.content, call.arguments) &&
            (failure.result.content === result.content ||
              (guidance && failure.result.content + guidance === result.content)) &&
            isDeepStrictEqual(await runs.readNativeToolFailure?.(run.id, failure.callId), failure)
          )
            continue;
          // Legacy failed calls have no successful evidence. Only their exact
          // recorded failure representation may pass for model recovery.
          const failed = (await runs.listCalls(run.id, ['failed', 'canceled'])).filter(
            (entry) =>
              entry.kind === 'tool' &&
              entry.capabilityId === call.name &&
              entry.input.toolCallId === call.id &&
              entry.input.rawArguments === call.arguments
          );
          if (failed.length === 1) {
            const entry = failed[0]!;
            const text = `tool failed: ${entry.error?.code ?? entry.status}${entry.error?.message && entry.error.message !== entry.error.code ? `\n${entry.error.message}` : ''}`;
            if (result.content === text) continue;
          }
          // A call the harness aborted before dispatch has no ledger evidence.
          // Only its exact canonical abort receipt may stand in for that evidence.
          if (
            (!failed.length || failed[0]!.input['notDispatched'] === true) &&
            isAbortedBeforeDispatch(result.content)
          )
            continue;
          throw new Error(`core_memory_input_evidence_unavailable:${call.id}:${call.name}`);
        }
        const recordedArgs = verifyPair(call, result, evidence);
        if (evidence.tool === 'memory.read') await authorizeCurrent(evidence);
        else if (evidence.tool === 'agent.result') {
          const parameters = parseEvidence(recordedArgs);
          if (object(parameters) && parameters.part === 'index') {
            validateAgentResultIndex(parameters, parseEvidence(evidence.result.content));
            if (!isDeepStrictEqual(await canonical(evidence.callId), evidence))
              throw new Error('core_memory_input_evidence_changed');
            continue;
          }
          if (!object(parameters) || typeof parameters.callId !== 'string')
            throw new Error('core_memory_input_copy_invalid');
          const copy = parseEvidence(evidence.result.content);
          if (!object(copy) || typeof copy.callId !== 'string')
            throw new Error('core_memory_input_copy_invalid');
          if (copy.historical === true) {
            const checked = await history()?.readCallResult?.(
              sourceRun(),
              recordedEvidenceParameters(parameters, copy),
              request.signal
            );
            if (!checked || !isDeepStrictEqual(checked, copy))
              throw new Error('core_memory_input_copy_mismatch');
            if (!isDeepStrictEqual(await canonical(evidence.callId), evidence))
              throw new Error('core_memory_input_evidence_changed');
            continue;
          }
          const part = parameters.part ?? 'result';
          const source =
            part === 'failure'
              ? await runs.readNativeToolFailure?.(run.id, copy.callId)
              : await canonical(copy.callId);
          if (!source || ['agent.result', 'session.evidence.read'].includes(source.tool))
            throw new Error('core_memory_input_copy_unavailable');
          if (part === 'failure' && !toolFailureReadbackSupported(source.tool))
            throw new Error('core_memory_input_copy_unavailable');
          const expected = runEvidencePage(source, recordedEvidenceParameters(parameters, copy), {
            invalidPart: 'core_memory_input_copy_invalid',
            invalidRange: 'core_memory_input_copy_invalid',
            digestMismatch: 'core_memory_input_copy_mismatch'
          });
          if (!isDeepStrictEqual(copy, expected))
            throw new Error('core_memory_input_copy_mismatch');
          if (
            part === 'failure' &&
            !isDeepStrictEqual(await runs.readNativeToolFailure?.(run.id, source.callId), source)
          )
            throw new Error('core_memory_input_evidence_changed');
          if (source.tool === 'memory.read') await authorizeCurrent(source);
        } else {
          const parameters = parseEvidence(recordedArgs);
          if (
            !object(parameters) ||
            typeof parameters.reference !== 'string' ||
            typeof parameters.digest !== 'string'
          )
            throw new Error('core_memory_input_copy_invalid');
          // A read in this Run was authorized on its own, even for a source left out of the history.
          const sources = sessionToolEvidence(run.input.sessionContext?.sections ?? []).filter(
            (entry) =>
              entry.reference === parameters.reference && entry.digest === parameters.digest
          );
          if (sources.length !== 1) throw new Error('core_memory_input_copy_unavailable');
          const source = sources[0]!;
          if (protectedTools.has(source.tool)) {
            validateMemorySessionCopy(parameters, parseEvidence(evidence.result.content), source);
            const reader = history();
            const checked = await reader?.readMany(
              sourceRun(),
              [{ reference: source.reference, digest: source.digest }],
              request.signal
            );
            if (checked?.length !== 1 || !isDeepStrictEqual(checked[0], source))
              throw new Error('core_memory_input_history_unavailable');
          }
        }
        if (!isDeepStrictEqual(await canonical(evidence.callId), evidence))
          throw new Error('core_memory_input_evidence_changed');
      }
      const current = await ('bindingProof' in run
        ? runs.getRunAuthority!(run.id)
        : runs.getRun(run.id));
      if (!current || !isDeepStrictEqual(authority(current), expectedAuthority))
        throw new Error('core_memory_input_context_changed');
      if (run.input.sessionContext && !(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      request.signal?.throwIfAborted();
    }
  };
}
