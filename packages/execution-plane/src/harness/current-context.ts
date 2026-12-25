import { requireDefaultAgentRuntimeDeepEqual } from '@keeco/agent-runtime/portable';
const isDeepStrictEqual = (left: unknown, right: unknown): boolean =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(left, right);
import {
  assertHistoryAdoption,
  historyContentDigest,
  keepsToolList,
  sessionContextTranscript,
  referenceRequestFacts,
  type AgentHistoryComposer,
  type DriverTranscriptEntry,
  type InvocationContext,
  type WithheldHistory,
  type ExecutionPrincipal,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import type { GovernedHistoryProjection } from './models.js';
import { withAgentBindingUse, type AgentBindingUseGuard } from '../agent-binding-use.js';
import {
  historySections,
  nativeWithheldHistory,
  resolveNativeCapacity,
  type NativeCapacityResolver
} from './context.js';
import type { SessionHistory } from './session-request.js';
import { replaySession, type RecordedRequest } from './session-replay.js';

type CurrentRun = Pick<
  RunRecord,
  'id' | 'tenantId' | 'workspaceId' | 'status' | 'input' | 'binding'
>;

const REMEMBERED_REPLAYS = 16;

async function replayRun(
  runs: Pick<RunStore, 'getRun' | 'readNativeLastRequest'>,
  invocation: InvocationContext,
  given: readonly DriverTranscriptEntry[],
  withheld: WithheldHistory | undefined,
  route: { provider: string; model: string }
): Promise<SessionHistory> {
  const run = await runs.getRun(invocation.runId);
  const context = run?.input.sessionContext;
  if (!run || !context || run.binding?.closureDigest !== invocation.bindingDigest)
    throw new Error('native_current_context_unauthorized');
  const { principal } = run.input;
  return replaySession({
    sections: historySections(context.sections, withheld),
    given,
    route,
    async load(runId) {
      const prior = runId === run.id ? null : await runs.getRun(runId);
      // Only the same person's own turn of this Session, in the same written form.
      if (
        !prior ||
        !principal ||
        !keepsToolList(prior.binding) ||
        !isDeepStrictEqual(prior.binding?.tools, run.binding?.tools) ||
        prior.tenantId !== run.tenantId ||
        prior.workspaceId !== run.workspaceId ||
        prior.input.sessionContext?.sessionId !== context.sessionId ||
        prior.input.sessionContext.parentRunId !== context.parentRunId ||
        !isDeepStrictEqual(prior.input.principal?.subject, principal.subject)
      )
        return;
      return (await runs.readNativeLastRequest?.(runId)) as RecordedRequest | undefined;
    }
  });
}

/** The Harness supplies execution facts; the replaceable Composer owns selection. */
export function nativeCurrentRunContext(
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun' | 'readNativeLastRequest'> & {
    createContextReader?(id: string): () => Promise<CurrentRun | null>;
    withBindingCommitGuard?: AgentBindingUseGuard;
  },
  resolveComposer: () => AgentHistoryComposer,
  capacityOf?: NativeCapacityResolver
): GovernedHistoryProjection {
  // The history of a Run is sealed, so every request of that Run repeats one result.
  const replays = new Map<string, Promise<SessionHistory>>();
  return {
    async replay(invocation, history, options) {
      const withheld = nativeWithheldHistory(options.contextEvidence);
      const key = historyContentDigest(
        JSON.stringify([
          invocation.runId,
          options.provider,
          options.model,
          withheld ?? null,
          history.text
        ])
      );
      let replay = replays.get(key);
      if (!replay) {
        replay = replayRun(runs, invocation, history.entries, withheld, options);
        replays.set(key, replay);
        replay.catch(() => replays.delete(key));
        if (replays.size > REMEMBERED_REPLAYS) replays.delete(replays.keys().next().value!);
      }
      return replay;
    },
    async project(invocation, request, hasNativeSessionHistory, withheldHistory) {
      const read =
        runs.createContextReader?.(invocation.runId) ?? (() => runs.getRun(invocation.runId));
      // The sealed identity rides the return value instead of closure
      // assignment — control-flow analysis cannot narrow closure-written
      // locals at the use site (review 2026-10-09 #1).
      const current = async (signal?: AbortSignal) => {
        signal?.throwIfAborted();
        const run = await read();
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
          model: invocation.modelIdentifier
            ? { identifier: invocation.modelIdentifier, modelCatalogId: invocation.modelCatalogId }
            : run.binding.model,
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
      const continuity =
        sealed.binding.sessionContinuityVersion === 1
          ? { sessionContinuityVersion: 1 as const }
          : {};
      const checks = { ...continuity, ...(withheldHistory ? { withheldHistory } : {}) };
      const projected = await composer.projectHistory({
        ...continuity,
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
        ...checks,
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
            rechecked.binding.sessionContinuityVersion !==
              sealed.binding.sessionContinuityVersion ||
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
                {
                  ...checks,
                  ...facts,
                  transcript: projected.transcript,
                  ...(signal ? { signal } : {})
                },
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
