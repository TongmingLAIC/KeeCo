import { requireDefaultAgentRuntimeDeepEqual } from '@keeco/agent-runtime/portable';
const isDeepStrictEqual = (left: unknown, right: unknown): boolean =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(left, right);
import {
  assertHistoryAdoption,
  sessionContextTranscript,
  referenceRequestFacts,
  type AgentHistoryComposer,
  type ExecutionPrincipal,
  type RunStore
} from '@keeco/agent-runtime';
import type { GovernedHistoryProjection } from './models.js';
import { withAgentBindingUse, type AgentBindingUseGuard } from '../agent-binding-use.js';
import { resolveNativeCapacity, type NativeCapacityResolver } from './context.js';

/** The Harness supplies execution facts; the replaceable Composer owns selection. */
export function nativeCurrentRunContext(
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'> & {
    withBindingCommitGuard?: AgentBindingUseGuard;
  },
  resolveComposer: () => AgentHistoryComposer,
  capacityOf?: NativeCapacityResolver
): GovernedHistoryProjection {
  return {
    async project(invocation, request, hasNativeSessionHistory) {
      // The sealed identity rides the return value instead of closure
      // assignment — control-flow analysis cannot narrow closure-written
      // locals at the use site (review 2026-10-09 #1).
      const current = async (signal?: AbortSignal) => {
        signal?.throwIfAborted();
        const run = await runs.getRun(invocation.runId);
        if (
          !run ||
          run.status !== 'running' ||
          !run.binding ||
          run.binding.closureDigest !== invocation.bindingDigest ||
          run.tenantId !== invocation.principal.tenantId ||
          run.workspaceId !== invocation.principal.workspaceId ||
          run.input.principal?.subject.id !== invocation.principal.subjectId ||
          run.input.principal?.subject.kind !== invocation.principal.subjectKind ||
          !isDeepStrictEqual(run.input.principal, run.binding.principal)
        )
          throw new Error('native_current_context_unauthorized');
        if (run.input.sessionContext) {
          const access = await runs.revalidateSessionRun?.(run.id);
          if (!access?.ok)
            throw new Error(access?.reason ?? 'native_current_context_authorization_unavailable');
        }
        signal?.throwIfAborted();
        return {
          binding: run.binding,
          facts: referenceRequestFacts({
            runId: run.id,
            principal: run.input.principal,
            scope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
            ...(run.input.sessionContext ? { sessionId: run.input.sessionContext.sessionId } : {}),
            ...(run.input.context ? { reference: run.input.context } : {})
          }),
          taskMedia: run.input.materialParts?.length
            ? [
                {
                  role: 'user' as const,
                  content: 'Authorized task materials',
                  contentParts: run.input.materialParts
                }
              ]
            : [],
          historyMedia: sessionContextTranscript(
            run.input.sessionContext?.sections.filter((section) =>
              section.contentParts?.some((part) => part.type !== 'text' || part.source)
            ) ?? []
          ),
          model: run.binding.model ?? null,
          principal: (run.input.principal ?? null) as ExecutionPrincipal | null
        };
      };
      const sealed = await current(request.signal);
      const facts = sealed.facts;
      // D-1/C-1: advisory capacity facts from the sealed model identity,
      // bounded and cancellable (review 2026-10-09 #4) — an optional fact
      // never blocks the projection. Failure omits the field; dispatch
      // re-checks the budget itself.
      const capacity =
        capacityOf && sealed.model
          ? await resolveNativeCapacity(
              capacityOf,
              {
                identifier: sealed.model.identifier,
                modelCatalogId: sealed.model.modelCatalogId ?? null,
                principal: sealed.principal
                  ? { tenantId: sealed.principal.tenantId, userId: sealed.principal.subject.id }
                  : null
              },
              request.signal
            )
          : null;
      const composer = resolveComposer();
      const projected = await composer.projectHistory({
        ...facts,
        iteration: 0,
        transcript: [
          ...sealed.taskMedia,
          ...(hasNativeSessionHistory ? [] : sealed.historyMedia),
          ...request.transcript
        ],
        tools: request.tools,
        ...(request.instructions ? { instructions: request.instructions } : {}),
        ...(capacity ? { capacity } : {}),
        ...(request.signal ? { signal: request.signal } : {})
      });
      if (projected.compactedEntryCount && !projected.historyAdoption)
        throw new Error('native_current_context_adoption_unavailable');
      const adoption = projected.historyAdoption;
      if (adoption) assertHistoryAdoption(facts, adoption, projected.transcript, request.tools);
      const inputValidators = await composer.validateInput?.({
        ...facts,
        transcript: projected.transcript,
        ...(request.signal ? { signal: request.signal } : {})
      });
      return {
        transcript: projected.transcript,
        strategyVersion: projected.strategyVersion,
        ...(inputValidators ? { inputValidators } : {}),
        ...(adoption ? { adoption } : {}),
        async validate(signal) {
          const rechecked = await current(signal);
          if (
            resolveComposer() !== composer ||
            !isDeepStrictEqual(rechecked.facts, facts) ||
            !isDeepStrictEqual(rechecked.taskMedia, sealed.taskMedia) ||
            !isDeepStrictEqual(rechecked.historyMedia, sealed.historyMedia)
          )
            throw new Error('native_current_context_changed');
          await withAgentBindingUse(
            rechecked.binding,
            runs.withBindingCommitGuard,
            async () => {
              if (adoption)
                await composer.validateHistory(
                  { ...facts, ...(signal ? { signal } : {}) },
                  adoption
                );
              await composer.validateInput?.(
                { ...facts, transcript: projected.transcript, ...(signal ? { signal } : {}) },
                inputValidators
              );
              signal?.throwIfAborted();
            },
            'none',
            'model.generate'
          );
        }
      };
    }
  };
}
