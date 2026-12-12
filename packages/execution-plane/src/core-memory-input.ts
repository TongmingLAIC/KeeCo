import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import { toolFailureGuidance } from '@keeco/harness/runtime/tools';
import type { AgentInputGuard } from '@keeco/agent-context';
import {
  historyContentDigest,
  nativeToolReceiptLocator,
  sessionToolEvidence,
  type RunStore,
  type RunToolEvidence
} from '@keeco/agent-runtime/portable';
import { parseResourceMemoryMaterials } from '@keeco/plugins/memory/portable';
import {
  evidencePage,
  recordedEvidenceParameters,
  validateAgentResultIndex,
  toolFailureReadbackSupported
} from '@keeco/plugins/sessions';
import {
  readAgentMemory,
  type AgentMemorySource,
  type AgentMemoryContexts
} from '@keeco/plugins/memory/portable';
import { coreMemoryRunEvidenceAuthorizer } from './core-memory-evidence.js';
import type { SessionEvidenceOptions, SessionEvidenceReader } from './session-evidence.js';
import {
  authorizeMemoryCopy,
  memoryHistoryValue,
  validateMemorySessionCopy,
  type MemoryEvidenceLineagePorts
} from './memory-evidence-lineage.js';

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const sameJson = (left: string, right: string) => {
  try {
    return isDeepStrictEqual(JSON.parse(left), JSON.parse(right));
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

/** Extend a domain router without making Memory depend on Office or its backend. */
export function withCoreMemoryEvidence(
  fallback: SessionEvidenceOptions['authorizeSources'],
  memory: () => AgentMemorySource | null,
  lineage?: MemoryEvidenceLineagePorts
): SessionEvidenceOptions['authorizeSources'] {
  return async (run, evidence, signal, ancestry, sourceScope) => {
    signal?.throwIfAborted();
    const results: (boolean | 'unsupported')[] = evidence.map(() => 'unsupported');
    const other = evidence.flatMap((entry, index) =>
      entry.tool !== 'memory.read' &&
      !(lineage && ['agent.result', 'session.evidence.read'].includes(entry.tool))
        ? [{ entry, index }]
        : []
    );
    if (other.length) {
      const decisions = await fallback(
        run,
        other.map(({ entry }) => entry),
        signal,
        ancestry,
        sourceScope
      );
      if (decisions.length !== other.length) throw new Error('memory_evidence_router_incomplete');
      other.forEach(({ index }, position) => {
        results[index] = decisions[position]!;
      });
    }
    const selected = evidence.flatMap((entry, index) =>
      entry.tool === 'memory.read' ? [{ entry, index }] : []
    );
    if (lineage) {
      for (let index = 0; index < evidence.length; index++) {
        const entry = evidence[index]!;
        if (['agent.result', 'session.evidence.read'].includes(entry.tool))
          results[index] = await authorizeMemoryCopy(run, entry, lineage, signal, ancestry);
      }
    }
    if (!selected.length) return results;
    const owner = memory();
    if (!owner) throw new Error('core_memory_evidence_unavailable');
    const current = await readAgentMemory(owner, {
      runId: run.id,
      principal: run.input.principal ?? null,
      scope: run,
      ...(signal ? { signal } : {}),
      ...(run.input.sessionContext ? { sessionId: run.input.sessionContext.sessionId } : {})
    });
    for (const { entry, index } of selected) {
      try {
        const value = memoryHistoryValue(entry.content);
        if (Object.keys(value).length !== 1 || typeof value.text !== 'string') {
          results[index] = 'unsupported';
          continue;
        }
        const previous =
          value.text === '' ? null : parseResourceMemoryMaterials(JSON.parse(value.text));
        results[index] = owner.authorizeHistory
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
          : isDeepStrictEqual(previous, current === null ? null : JSON.parse(current));
      } catch {
        results[index] = 'unsupported';
      }
    }
    return results;
  };
}

/** Full and projected model views share this domain check; no text scanning or rewriting. */
export function coreMemoryInputGuard(
  runs: Pick<
    RunStore,
    'getRun' | 'readToolEvidence' | 'readNativeToolFailure' | 'revalidateSessionRun' | 'listCalls'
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
      const candidates = request.transcript.filter(
        (entry) =>
          entry.role === 'tool' &&
          (protectedTools.has(entry.toolName ?? '') ||
            calls.some((call) => call.id === entry.toolCallId && protectedTools.has(call.name)))
      );
      if (!candidates.length && !request.sessionId) return;
      request.signal?.throwIfAborted();
      const run = await runs.getRun(request.runId);
      if (
        !run ||
        run.status !== 'running' ||
        !isDeepStrictEqual(run.input.principal, request.principal) ||
        !isDeepStrictEqual(run.binding?.principal, request.principal) ||
        run.tenantId !== request.scope?.tenantId ||
        run.workspaceId !== request.scope?.workspaceId ||
        run.input.sessionContext?.sessionId !== request.sessionId ||
        !isDeepStrictEqual(run.input.context, request.reference)
      )
        throw new Error('core_memory_input_context_mismatch');
      const historical = run.input.sessionContext
        ? sessionToolEvidence(run.input.sessionContext.sections)
        : [];
      // A known memory trace must not fall through to opaque user text when
      // the Session decoder cannot prove a complete call/result pair.
      for (const section of run.input.sessionContext?.sections ?? []) {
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
          run,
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
            const origin = await runs.getRun(previous.runId);
            const checked =
              origin &&
              (await history()?.readCallResult?.(
                origin,
                recordedEvidenceParameters(parameters, copy),
                request.signal,
                run
              ));
            if (!checked || !isDeepStrictEqual(checked, copy))
              throw new Error('core_memory_input_historical_copy_unsupported');
            continue;
          }
        }
        if (previous.tool === 'agent.result' && object(parameters) && parameters.part === 'index') {
          validateAgentResultIndex(parameters, memoryHistoryValue(previous.content));
          const checked = await history()?.readMany(
            run,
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
          const origin = await runs.getRun(previous.runId);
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
            run,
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
          run,
          evidence,
          request.signal
        );
      };
      for (const result of candidates) {
        const matching = calls.filter((call) => call.id === result.toolCallId);
        if (
          matching.length !== 1 ||
          !result.toolCallId ||
          (result.toolName !== undefined && result.toolName !== matching[0]!.name)
        )
          throw new Error('core_memory_input_pair_invalid');
        const call = matching[0]!;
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
            sameJson(failure.arguments.content, call.arguments) &&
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
          throw new Error('core_memory_input_evidence_unavailable');
        }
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
            : sameJson(evidence.arguments.content, call.arguments)) ||
          !(evidence.result.encoding === 'text'
            ? evidence.result.content === receiptContent
            : sameJson(evidence.result.content, receiptContent))
        )
          throw new Error('core_memory_input_evidence_mismatch');
        if (evidence.tool === 'memory.read') await authorizeCurrent(evidence);
        else if (evidence.tool === 'agent.result') {
          const parameters = parseEvidence(evidence.arguments.content);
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
              run,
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
          const original =
            part === 'result' || part === 'failure'
              ? source.result
              : part === 'arguments'
                ? source.arguments
                : null;
          if (!original) throw new Error('core_memory_input_copy_invalid');
          if (
            !isDeepStrictEqual(copy, {
              callId: source.callId,
              tool: source.tool,
              part,
              ...(part === 'failure' ? { outcome: 'failed' } : {}),
              contentDigest: historyContentDigest(original.content),
              encoding: original.encoding,
              rangeUnit: 'utf16-code-units',
              ...evidencePage(
                original.content,
                recordedEvidenceParameters(parameters, copy),
                'core_memory_input_copy_invalid'
              )
            })
          )
            throw new Error('core_memory_input_copy_mismatch');
          if (
            part === 'failure' &&
            !isDeepStrictEqual(await runs.readNativeToolFailure?.(run.id, source.callId), source)
          )
            throw new Error('core_memory_input_evidence_changed');
          if (source.tool === 'memory.read') await authorizeCurrent(source);
        } else {
          const parameters = parseEvidence(evidence.arguments.content);
          if (
            !object(parameters) ||
            typeof parameters.reference !== 'string' ||
            typeof parameters.digest !== 'string'
          )
            throw new Error('core_memory_input_copy_invalid');
          const sources = historical.filter(
            (entry) =>
              entry.reference === parameters.reference && entry.digest === parameters.digest
          );
          if (sources.length !== 1) throw new Error('core_memory_input_copy_unavailable');
          const source = sources[0]!;
          if (protectedTools.has(source.tool)) {
            validateMemorySessionCopy(parameters, parseEvidence(evidence.result.content), source);
            const reader = history();
            const checked = await reader?.readMany(
              run,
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
      const current = await runs.getRun(run.id);
      if (!current || !isDeepStrictEqual(authority(current), expectedAuthority))
        throw new Error('core_memory_input_context_changed');
      if (run.input.sessionContext && !(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      request.signal?.throwIfAborted();
    }
  };
}
