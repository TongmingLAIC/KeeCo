import type { RunSubmit, ScheduledTaskHandoff } from '@keeco/contracts';
import { truncateText } from '@keeco/contracts/utf8';
import type { ExecutionBinding, RunRecord, RunStore } from '@keeco/agent-runtime';
import type {
  SessionService,
  SessionStore,
  SessionAdmissionStore,
  SessionDelegationStore
} from '@keeco/plugins/sessions';

export interface BoundSessionEntryInput {
  title?: string;
  /** Marks this input as a scheduled task's handoff note. */
  scheduledTask?: ScheduledTaskHandoff;
  projectId?: string;
  targetSessionId?: string;
  sourceId: string;
  submission: RunSubmit;
  binding: ExecutionBinding;
}
/** Host-only entry adapter. Credentials/publications are resolved by the caller;
 * Session owns input admission, ordering, context, recovery and execution. */
export class BoundSessionEntry {
  constructor(
    private readonly options: {
      sessions: SessionService;
      store: SessionStore;
      admission: SessionAdmissionStore;
      ledger: RunStore;
      questions: Pick<SessionDelegationStore, 'listQuestions' | 'delegationOfChildRun'>;
    }
  ) {}

  async open(input: {
    tenantId: string;
    workspaceId: string;
    ownerUserId: string;
    sourceId: string;
    title: string;
    projectId?: string;
  }) {
    const { session } = await this.options.store.ensureSessionByAlias({
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      sourceKind: 'agent-execution',
      sourceId: input.sourceId,
      ownerType: 'human',
      ownerId: input.ownerUserId,
      title: truncateText(input.title, 120),
      now: new Date()
    });
    if (
      session.workspaceId !== input.workspaceId ||
      session.ownerType !== 'human' ||
      session.ownerId !== input.ownerUserId
    )
      throw new Error('session_entry_owner_conflict');
    return session.id;
  }

  async find(input: BoundSessionEntryInput): Promise<RunRecord | null> {
    const receipt = await this.options.admission.getSubmission(
      input.binding.principal.tenantId,
      'execution-entry',
      input.submission.idempotencyKey
    );
    if (!receipt?.inputId) return null;
    const expectedSessionId =
      input.targetSessionId ??
      (
        await this.options.store.resolveAlias(
          input.binding.principal.tenantId,
          'agent-execution',
          input.sourceId
        )
      )?.sessionId;
    if (!receipt.sessionId || expectedSessionId !== receipt.sessionId)
      throw new Error('session_entry_source_conflict');
    const accepted = await this.options.admission.getInput(
      input.binding.principal,
      receipt.sessionId,
      receipt.inputId
    );
    if (
      !accepted ||
      (accepted.content as { text?: string } | null)?.text !== input.submission.prompt
    )
      throw new Error('session_entry_input_conflict');
    const run = await this.options.ledger.getRunByIdempotency(
      input.binding.principal,
      `session-input:${receipt.inputId}`
    );
    if (run && run.input.sessionContext?.sessionId !== receipt.sessionId)
      throw new Error('session_entry_run_conflict');
    return run;
  }

  async cancelDedicatedSession(
    initial: RunRecord,
    sourceId: string,
    token: string
  ): Promise<'canceling' | 'canceled' | null> {
    const sessionId = initial.input.sessionContext?.sessionId;
    const principal = initial.input.principal;
    if (!sessionId || principal?.subject.kind !== 'user')
      throw new Error('session_entry_context_missing');
    const alias = await this.options.store.resolveAlias(
      initial.tenantId,
      'agent-execution',
      sourceId
    );
    if (alias?.sessionId !== sessionId) return null;
    const result = await this.options.sessions.control(
      { tenantId: initial.tenantId },
      { type: 'human', id: principal.subject.id },
      sessionId,
      { action: 'stop', scope: 'session', controlToken: token }
    );
    if (!result.ok) throw new Error(`session_entry_cancel_refused:${result.code}`);
    return result.outcome === 'stopping' ? 'canceling' : 'canceled';
  }

  async outcome(
    initial: RunRecord,
    requiredOperations: readonly (readonly string[])[] = []
  ): Promise<{ status: 'running' | 'succeeded' | 'failed'; reason?: string }> {
    const sessionId = initial.input.sessionContext?.sessionId;
    if (!sessionId) throw new Error('session_entry_context_missing');
    const scope = { tenantId: initial.tenantId };
    const session = await this.options.store.getSession(scope, sessionId);
    if (!session || session.dispatchPaused || session.lifecycle !== 'open')
      return { status: 'failed', reason: 'session_stopped' };
    const questions = await this.options.questions.listQuestions(scope, sessionId);
    let latest = initial;
    const runIds = new Set([initial.id]);
    const delegationParents = new Map<string, string | null>();
    const belongsToEntry = async (runId: string) => {
      const visited = new Set<string>();
      let current: string | null = runId;
      while (current && !visited.has(current)) {
        if (runIds.has(current)) return true;
        visited.add(current);
        let parent = delegationParents.get(current);
        if (parent === undefined) {
          const delegation = await this.options.questions.delegationOfChildRun(
            scope,
            sessionId,
            current
          );
          parent = delegation?.parentRunId ?? null;
          delegationParents.set(current, parent);
        }
        current = parent;
      }
      return false;
    };
    const inputSeqs = new Set<number>();
    let afterSeq = 0;
    for (;;) {
      const inputs = await this.options.admission.listInputs(scope, sessionId, {
        afterSeq,
        limit: 1000,
        withContinuationRunId: true
      });
      for (const input of inputs) {
        const id = (input.claim as { claimedByRun?: string } | null)?.claimedByRun;
        const parent = (input.authorityCeiling as { continuationRunId?: string } | null)
          ?.continuationRunId;
        // Admission seals the predecessor on a continuation. An ordinary message
        // in this session has its own input and cannot complete the scheduled work.
        if (
          id !== initial.id &&
          initial.idempotencyKey !== `session-input:${input.id}` &&
          !(parent && (await belongsToEntry(parent)))
        )
          continue;
        inputSeqs.add(input.inputSeq);
        if (['accepted', 'queued', 'blocked'].includes(input.status)) return { status: 'running' };
        if (['failed', 'rejected', 'canceled'].includes(input.status))
          return {
            status: 'failed',
            reason: input.blockedReason ?? `session_input_${input.status}`
          };
        const run = id === initial.id ? initial : id ? await this.options.ledger.getRun(id) : null;
        if (!run) return { status: 'running' };
        latest = run;
        runIds.add(run.id);
      }
      if (inputs.length < 1000) break;
      afterSeq = inputs.at(-1)!.inputSeq;
    }
    let refusedContinuation = false;
    for (const question of questions) {
      const pending = question.status === 'asked' || question.answerEffectsPending;
      const refused =
        question.status === 'answered' && question.followUpRequested && !question.followUpInputId;
      if (!pending && !refused) continue;
      const owned = question.askedByRun
        ? await belongsToEntry(question.askedByRun)
        : typeof question.sourceInputSeq === 'number' && inputSeqs.has(question.sourceInputSeq);
      if (!owned) continue;
      if (pending) return { status: 'running' };
      refusedContinuation = true;
    }
    if (refusedContinuation) return { status: 'failed', reason: 'question_continuation_refused' };
    if (latest.status === 'succeeded') {
      if (requiredOperations.length) {
        const operations = requiredOperations.flat();
        const completed = new Set<string>();
        for (const id of runIds) {
          const results = await this.options.ledger.listNativeToolResults?.(id, operations);
          for (const result of results ?? []) completed.add(result.tool);
        }
        if (requiredOperations.some((operations) => !operations.some((op) => completed.has(op))))
          return { status: 'failed', reason: 'automation_resource_not_executed' };
      }
      return { status: 'succeeded' };
    }
    if (latest.status === 'failed' || latest.status === 'canceled')
      return { status: 'failed', reason: latest.failure?.code ?? 'execution_canceled' };
    return { status: 'running' };
  }

  async submit(input: BoundSessionEntryInput): Promise<RunRecord> {
    const { principal } = input.binding;
    if (principal.subject.kind !== 'user') throw new Error('session_entry_user_required');
    const sessionId =
      input.targetSessionId ??
      (await this.open({
        ...principal,
        sourceId: input.sourceId,
        ownerUserId: principal.subject.id,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        title: input.title ?? input.submission.prompt
      }));
    if (input.targetSessionId) {
      const session = await this.options.store.getSession(principal, sessionId);
      if (
        input.projectId ||
        !session ||
        session.lifecycle !== 'open' ||
        session.workspaceId !== principal.workspaceId ||
        session.ownerType !== 'human' ||
        session.ownerId !== principal.subject.id
      )
        throw new Error('session_entry_target_unavailable');
    }
    const prior = await this.options.admission.getSubmission(
      principal.tenantId,
      'execution-entry',
      input.submission.idempotencyKey
    );
    const accepted = await this.options.sessions.submit(
      principal,
      {
        type: 'service',
        id: 'execution-entry',
        authorityCeiling: {
          tenantId: principal.tenantId,
          onBehalfOf: { userId: principal.subject.id, source: principal.source },
          ...(principal.accountAuthentication
            ? { accountAuthentication: principal.accountAuthentication }
            : {}),
          ...(principal.localOwnerAuthentication
            ? { localOwnerAuthentication: principal.localOwnerAuthentication }
            : {}),
          entryBinding: input.binding,
          entryBudget: input.submission.budget
        }
      },
      {
        sessionId,
        submissionToken: input.submission.idempotencyKey,
        kind: 'advance',
        content: {
          text: input.submission.prompt,
          ...(input.scheduledTask ? { scheduledTask: input.scheduledTask } : {})
        },
        executionOptions: {
          ...(input.submission.approvalMode ? { approvalMode: input.submission.approvalMode } : {})
        }
      }
    );
    if (!accepted.ok) throw new Error(`session_entry_refused:${accepted.code}`);
    if (prior?.status === 'accepted' && !(await this.find(input)))
      await this.options.sessions.resumeSession(principal, sessionId);
    const run = await this.find(input);
    // A queued input is already durable; the same key can be retried without
    // bypassing Session's single active mainline or duplicating execution.
    if (!run) throw new Error('session_entry_pending');
    return run;
  }
}
