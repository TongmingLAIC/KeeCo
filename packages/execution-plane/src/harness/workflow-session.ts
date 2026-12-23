import type { AgentPlatformStore } from '@keeco/agent-platform';
import {
  SessionRunProjection,
  type SessionAdmissionStore,
  type SessionStore
} from '@keeco/session/portable';

/**
 * US11 workflow entry (migration map §2, Workflows row): every workflow
 * execution the graph lane submits becomes the ROOT run of its own unified
 * Session, sealed 'graph' — one Session per execution (the execution is the
 * discrete task; its graph artifact is the run), owned by the human who
 * created the execution. The lane keeps its own durable facts (the
 * `workflow:{executionId}` idempotency key, the claim CAS, terminal
 * reconciliation); this projection carries product identity only.
 *
 * Failure discipline (same as the native/A2A/ACP entries): the runtime
 * projects BEFORE the claim CAS records the run mapping, so a projection
 * failure leaves the claim stale-reclaimable — the next pump pass converges
 * the same run via the durable key and re-projects idempotently
 * (ensureSessionByAlias converges, re-bind is a no-op UPDATE, the
 * run.started fact is source-id idempotent).
 */
export interface WorkflowSessionProjection {
  projectSubmittedExecution(input: {
    readonly executionId: string;
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly workflowId: string;
    readonly createdBy: string;
    readonly runId: string;
    /** Persisted payload from a human-triggered execution; never re-admitted as a new input. */
    readonly userInput?: unknown;
    /**
     * Sealed graph identity: compile version + IR digests of the exact
     * plan this execution runs. A re-submission against a changed plan lands
     * a NEW fact in the same session — the timeline shows the graph change.
     */
    readonly graph?: {
      readonly planDigest: string;
      readonly definitionDigest: string;
      readonly planVersion: string;
      readonly nodeCount: number;
      readonly runtimeRevisionId: string;
      readonly runtimeRevisionDigest: string;
    };
  }): Promise<void>;
}

const TITLE_MAX_RUNES = 60;

/**
 * The workflow execution's alias source key: the execution row id itself
 * (globally unique). The 'workflow' source kind carries the namespace, so
 * the key never collides with any other entry's alias.
 */
export function workflowConversationSourceId(executionId: string): string {
  return executionId;
}

export class SessionWorkflowProjection implements WorkflowSessionProjection {
  private readonly store: SessionStore;
  private readonly runs: SessionRunProjection;
  private readonly workflows: Pick<AgentPlatformStore, 'getWorkflow'> | null;
  private readonly now: () => Date;

  constructor(options: {
    store: SessionStore;
    admission: SessionAdmissionStore;
    /** Authored resource identity is owned by the platform store on every host. */
    workflows?: Pick<AgentPlatformStore, 'getWorkflow'> | null;
    now?: () => Date;
  }) {
    this.store = options.store;
    this.runs = new SessionRunProjection({ store: options.store, admission: options.admission });
    this.workflows = options.workflows ?? null;
    this.now = options.now ?? (() => new Date());
  }

  async projectSubmittedExecution(input: {
    readonly executionId: string;
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly workflowId: string;
    readonly createdBy: string;
    readonly runId: string;
    readonly userInput?: unknown;
    readonly graph?: {
      readonly planDigest: string;
      readonly definitionDigest: string;
      readonly planVersion: string;
      readonly nodeCount: number;
      readonly runtimeRevisionId: string;
      readonly runtimeRevisionDigest: string;
    };
  }): Promise<void> {
    const scope = { tenantId: input.tenantId };
    const { session } = await this.store.ensureSessionByAlias({
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      sourceKind: 'workflow',
      sourceId: workflowConversationSourceId(input.executionId),
      ownerType: 'human',
      ownerId: input.createdBy,
      title: await this.workflowTitle(input.tenantId, input.workflowId),
      now: this.now()
    });
    if (input.userInput !== undefined) {
      const value = input.userInput;
      // The editor's conversation contract is {question: string}. Preserve
      // all fields for other payloads instead of guessing a prose summary.
      const question =
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).length === 1 &&
        'question' in value &&
        typeof value.question === 'string'
          ? value.question
          : undefined;
      const text = typeof value === 'string' ? value : (question ?? JSON.stringify(value));
      const eventId = `workflow:${input.executionId}:input`;
      await this.store.appendEvents(scope, session.id, [
        {
          eventId,
          type: 'history.user_message',
          source: { kind: 'run', id: input.runId, eventId },
          actor: { type: 'human', id: input.createdBy },
          itemId: eventId,
          payload: {
            text,
            historical: true,
            sourceInputSeq: null,
            workflowExecutionId: input.executionId
          },
          occurredAt: this.now()
        }
      ]);
    }
    // The graph run IS the mainline of its execution's session: root role,
    // sealed 'graph' (the run's strategy was fixed at submission — the
    // projection records, never decides). No roster add: the executing
    // graph identity is sealed in the run binding, and there is no second
    // principal (the native-execution entry takes the same stance).
    await this.store.bindRun(
      scope,
      {
        sessionId: session.id,
        runId: input.runId,
        runRole: 'root',
        parentRunId: null,
        sealedStrategy: 'graph',
        stopEpoch: session.stopEpoch
      },
      this.now()
    );
    await this.store.setMainRun(scope, session.id, input.runId);
    // Non-item activity fact; idempotent by source event id.
    await this.runs.projectRunStarted(
      scope,
      session.id,
      { runId: input.runId, runRole: 'root' },
      this.now()
    );
    // G3 graph identity content (handoff §“记录输入/编译版本/IR摘要”): the
    // sealed compile version and IR digests ride the session log so the
    // execution's graph is recoverable content, not ledger-only state. The
    // event id carries the plan digest — re-running the same execution
    // against a changed plan appends the change instead of hiding it.
    if (input.graph) {
      const graph = input.graph;
      const eventId = `graph:${input.runId}:sealed:${graph.planDigest}`;
      await this.store.appendEvents(scope, session.id, [
        {
          eventId,
          type: 'graph.sealed',
          source: { kind: 'run', id: input.runId, eventId },
          actor: { type: 'service', id: 'workflow-lane' },
          itemId: eventId,
          payload: {
            title: '执行图已封存',
            status: 'succeeded',
            workflowId: input.workflowId,
            workflowExecutionId: input.executionId,
            runtimeRevisionId: graph.runtimeRevisionId,
            detail: JSON.stringify({
              planDigest: graph.planDigest,
              definitionDigest: graph.definitionDigest,
              runtimeRevisionDigest: graph.runtimeRevisionDigest,
              planVersion: graph.planVersion,
              nodeCount: graph.nodeCount
            })
          },
          occurredAt: this.now()
        }
      ]);
    }
  }

  /**
   * The workflow's authored name, capped like every other session title;
   * an unreadable or missing name degrades to a stable placeholder — the
   * title is presentation, never identity (the alias is).
   */
  private async workflowTitle(tenantId: string, workflowId: string): Promise<string> {
    const name = (await this.workflows?.getWorkflow(tenantId, workflowId))?.name.trim();
    if (!name) return 'Workflow execution';
    const runes = [...name];
    if (runes.length > TITLE_MAX_RUNES) {
      return `${runes.slice(0, TITLE_MAX_RUNES - 1).join('')}…`;
    }
    return name;
  }
}
