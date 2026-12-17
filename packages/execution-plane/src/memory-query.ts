import type { AgentReferenceRequest } from '@keeco/agent-context';
import type { RunRecord, RunStore } from '@keeco/agent-runtime/portable';
import {
  sameLocalOwnerExecutionAuthority,
  sessionDocumentReferencesSchema,
  type SessionDocumentReference
} from '@keeco/contracts';
import { jsonDomainDeepEqual as equal } from '@keeco/contracts/json-domain';
import {
  contentSourceInputSeq,
  contentVisible,
  readingPositionOf,
  type SessionAdmissionStore,
  type SessionInputRecord,
  type SessionProjectionStore,
  type SessionStore
} from '@keeco/plugins/sessions';
import type { MemoryCallService } from './memory-call-records.js';

type Reply = { tenantId: string; userId: string; sessionId: string; itemId: string };
export type MemoryFeedback = (ref: Reply) => Promise<'positive' | 'negative' | undefined>;

export function replyFeedbackSignal(store: {
  read(ref: Reply): Promise<{ rating: 'up' | 'down' } | null>;
}): MemoryFeedback {
  return async (ref) => {
    const rating = (await store.read(ref))?.rating;
    return rating === 'up' ? 'positive' : rating === 'down' ? 'negative' : undefined;
  };
}

interface MemoryQuerySources {
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  sessions: Pick<SessionStore, 'getSession' | 'listMemberships'> &
    Pick<SessionProjectionStore, 'readItemEvidence'>;
  admission: Pick<SessionAdmissionStore, 'listInputs'>;
  calls: () => Pick<MemoryCallService, 'readForRecall'> | undefined;
  feedbackFor?: MemoryFeedback | undefined;
}

function directTurn(run: RunRecord, request: AgentReferenceRequest) {
  const principal = run.input.principal;
  const context = run.input.sessionContext;
  return (
    run.executionKind === 'harness' &&
    run.tenantId === request.scope?.tenantId &&
    run.workspaceId === request.scope.workspaceId &&
    context?.sessionId === request.sessionId &&
    !!context?.answeringInputSeq &&
    !context.parentRunId &&
    !context.continuationRunId &&
    !context.externalAgent &&
    !context.discussionReview &&
    !run.parentRunId &&
    !run.input.context &&
    !run.binding?.agentDebug &&
    !run.binding?.catalogConsultation &&
    principal?.subject.kind === 'user' &&
    principal.tenantId === run.tenantId &&
    principal.workspaceId === run.workspaceId &&
    principal.subject.id === request.principal?.subject.id &&
    !principal.delegatedBy &&
    !principal.peerAccess &&
    ['trusted-local', 'http-session', 'ws-session'].includes(principal.source) &&
    equal(principal, run.binding?.principal)
  );
}

function claimedRun(
  input: SessionInputRecord,
  actor: Pick<Reply, 'tenantId' | 'userId' | 'sessionId'>
) {
  const claim = input.claim as { claimedByRun?: string; requestRef?: string } | null;
  return input.sessionId === actor.sessionId &&
    input.tenantId === actor.tenantId &&
    input.actorType === 'human' &&
    input.actorId === actor.userId &&
    (input.kind === 'advance' || input.kind === 'queue') &&
    claim?.requestRef === `session-input:${input.id}` &&
    typeof claim.claimedByRun === 'string'
    ? claim.claimedByRun
    : undefined;
}

/** The input ceiling is the host's verified selection. No prompt, document or annotation text participates. */
function selectedDocuments(input: SessionInputRecord, run: RunRecord) {
  const ceiling = input.authorityCeiling as {
    tenantId?: string;
    workspaceId?: string;
    executionBinding?: RunRecord['binding'];
    documentReferences?: unknown;
  } | null;
  if (
    run.idempotencyKey !== `session-input:${input.id}` ||
    ceiling?.tenantId !== run.tenantId ||
    ceiling.workspaceId !== run.workspaceId ||
    !run.binding?.closureDigest ||
    ceiling.executionBinding?.closureDigest !== run.binding.closureDigest ||
    !equal(ceiling.executionBinding.principal, run.input.principal)
  )
    return;
  if (ceiling.documentReferences === undefined) return [];
  const parsed = sessionDocumentReferencesSchema.safeParse(ceiling.documentReferences);
  if (parsed.success && run.binding.tools.some((tool) => tool.capability === 'office.use'))
    return parsed.data;
}

// Roles identify the materials being compared. Intent and the editable range belong only to this turn.
function documentRoles(documents: readonly SessionDocumentReference[]) {
  return [
    ...new Set(
      documents.map(({ selection, comparisonRole }) =>
        JSON.stringify([selection.documentId, selection.format, comparisonRole])
      )
    )
  ].sort();
}

/** A prior turn can identify current candidates, never supply memory text or a new search query. */
export function memoryQueryFor({
  runs,
  sessions,
  admission,
  calls,
  feedbackFor
}: MemoryQuerySources) {
  return async (request: AgentReferenceRequest) => {
    const run = await runs.getRun(request.runId);
    const prompt = run?.input.prompt ?? '';
    const { principal, sessionId, signal } = request;
    const context = run?.input.sessionContext;
    const seq = context?.answeringInputSeq;
    if (
      !run ||
      run.id !== request.runId ||
      run.status !== 'running' ||
      !sessionId ||
      !principal ||
      !equal(principal, run.input.principal) ||
      !context ||
      !seq ||
      seq < 1 ||
      seq < context.sourceInputSeq ||
      !directTurn(run, request)
    )
      return prompt;
    const actor = { tenantId: run.tenantId, userId: principal.subject.id, sessionId };
    signal?.throwIfAborted();
    if (!(await runs.revalidateSessionRun?.(run.id, sessionId))?.ok) return prompt;
    const session = await sessions.getSession(actor, sessionId);
    if (
      !session ||
      session.lifecycle !== 'open' ||
      session.workspaceId !== run.workspaceId ||
      session.ownerType !== 'human' ||
      session.ownerId !== actor.userId ||
      session.policyRevision !== context.policyRevision
    )
      return prompt;
    const active = (await sessions.listMemberships(actor, sessionId)).filter(
      (m) => m.status === 'active'
    );
    if (
      active.length !== 1 ||
      active[0]!.principalType !== 'human' ||
      active[0]!.principalId !== actor.userId ||
      active[0]!.role !== 'owner'
    )
      return prompt;
    // A missing, withdrawn or compacted turn breaks continuity. Never scan backwards for a match.
    const limit = seq > Math.max(1, context.sourceInputSeq) ? 2 : 1;
    const inputs = await admission.listInputs(actor, sessionId, {
      afterSeq: seq - limit,
      historyFromInputSeq: context.sourceInputSeq,
      limit
    });
    const current = inputs.find((row) => row.inputSeq === seq);
    if (
      !current ||
      claimedRun(current, actor) !== run.id ||
      !['accepted', 'queued', 'attached', 'runtime_received', 'applied'].includes(current.status)
    )
      return prompt;
    const documents = selectedDocuments(current, run);
    if (!documents) return prompt;
    const office = documents.map(({ selection, intent, comparisonRole, annotations }) => ({
      format: selection.format,
      intent: intent ?? 'suggest',
      ...(comparisonRole ? { comparisonRole } : {}),
      ...(annotations.some((note) => note.status === 'open') ? { annotated: true } : {})
    }));
    // Only a direct, admitted selection may activate a skill-specific reference.
    const admitted = (
      current.authorityCeiling as { executionBinding: NonNullable<RunRecord['binding']> }
    ).executionBinding;
    const entries =
      !run.binding?.agent && equal(admitted.skills ?? [], run.binding?.skills ?? [])
        ? (admitted.skills ?? []).flatMap(({ revisionSourceDigest, entryContentDigest }) =>
            entryContentDigest && entryContentDigest === revisionSourceDigest
              ? [entryContentDigest]
              : []
          )
        : [];
    const signals = {
      ...(entries.length ? { skillEntries: entries } : {}),
      ...(office.length ? { office } : {})
    };
    const fresh = office.length || entries.length ? { prompt, previous: [], ...signals } : prompt;
    const previous = inputs.find((row) => row.inputSeq === seq - 1);
    if (
      !previous ||
      limit !== 2 ||
      !['runtime_received', 'applied', 'processed'].includes(previous.status)
    )
      return fresh;
    // The current request can append additional input sections for Office and attachments.
    const historicalInput = (s: (typeof context.sections)[number]) =>
      s.role === 'input' && s.inputId !== current.id;
    const input = context.sections.findLast(historicalInput);
    const reply = context.sections.findLast((s) => s.role === 'agent' || historicalInput(s));
    const priorId = claimedRun(previous, actor);
    const reader = calls();
    if (
      !reader ||
      !priorId ||
      input?.inputId !== previous.id ||
      reply?.role !== 'agent' ||
      !('sourceItemId' in reply) ||
      typeof reply.sourceItemId !== 'string' ||
      (current.attachmentVersionIds.length &&
        !equal(current.attachmentVersionIds, previous.attachmentVersionIds))
    )
      return fresh;
    const prefix = `message:${priorId}:`;
    if (!reply.sourceItemId.startsWith(prefix)) return fresh;
    const callId = reply.sourceItemId.slice(prefix.length);
    const prior = await runs.getRun(priorId);
    if (
      !callId ||
      !prior ||
      prior.id !== priorId ||
      prior.status !== 'succeeded' ||
      !directTurn(prior, request) ||
      prior.input.sessionContext?.answeringInputSeq !== seq - 1 ||
      prior.input.sessionContext.policyRevision !== context.policyRevision ||
      !equal(prior.binding?.agent, run.binding?.agent) ||
      !(principal.localOwnerAuthentication
        ? sameLocalOwnerExecutionAuthority(
            principal.localOwnerAuthentication,
            prior.input.principal?.localOwnerAuthentication
          )
        : principal.accountAuthentication &&
          equal(principal.accountAuthentication, prior.input.principal?.accountAuthentication)) ||
      !(await runs.revalidateSessionRun?.(priorId, sessionId))?.ok
    )
      return fresh;
    const priorDocuments = selectedDocuments(previous, prior);
    if (!priorDocuments || !equal(documentRoles(documents), documentRoles(priorDocuments)))
      return fresh;
    signal?.throwIfAborted();
    const verified = await reader
      .readForRecall(actor, sessionId, `native-call:${priorId}:${callId}`, entries)
      .catch(() => null);
    signal?.throwIfAborted();
    if (!verified || verified.record.callId !== callId) return fresh;
    const { record: receipt, continuity } = verified;
    const sources = receipt.materials.flatMap(({ source, private: personal, reason }) =>
      personal &&
      reason === 'selected' &&
      source.provider === 'keeco.memory' &&
      source.resourceType === 'personal' &&
      source.part === 'entry'
        ? [{ id: source.id, revision: source.revision, digest: source.digest }]
        : []
    );
    let feedback: Awaited<ReturnType<MemoryFeedback>>;
    if (feedbackFor && sessions.readItemEvidence) {
      const position = readingPositionOf(session, active, 'human', actor.userId);
      const evidence = await sessions.readItemEvidence(actor, sessionId, [reply.sourceItemId]);
      const item = evidence.length === 1 && evidence[0];
      if (
        position &&
        item &&
        item.sessionId === sessionId &&
        item.itemId === reply.sourceItemId &&
        item.kind === 'agent_message' &&
        item.payload.runId === priorId &&
        item.payload.callId === callId &&
        contentVisible(position, item.audience, contentSourceInputSeq(item.payload))
      ) {
        feedback = await feedbackFor({ ...actor, itemId: item.itemId }).catch(() => undefined);
      }
    }
    signal?.throwIfAborted();
    if (!sources.length && !feedback && !continuity) return fresh;
    return {
      prompt,
      previous: sources,
      ...continuity,
      ...(sources.length ? { lastReply: reply.text.slice(0, 512) } : {}),
      ...signals,
      ...(feedback ? { feedback } : {})
    };
  };
}
