import type { Composition, RuntimePluginControls } from '@keeco/plugins/composition';
import { openSqliteBudgetReservations } from '@keeco/quota';
import {
  ownerReviewAutomation,
  sqliteAutomationSignalReader,
  type automationSignals
} from '@keeco/execution-plane';
import type { FastifyInstance } from 'fastify';
import type { Context } from '@keeco/cordis';
import type { SqliteDatabase } from '@keeco/storage';
import type {
  AgentRunService,
  ExecutionBindingAuthority,
  ExecutionPrincipal,
  RunStore
} from '@keeco/agent-runtime';
import {
  openSqliteAutomationStore,
  createAutomationPlugin,
  automationProjection,
  createAutomationAccess,
  createSessionAutomationTools,
  automationRunNotifier,
  AutomationError,
  type AutomationActor,
  type ResolveAutomationResources,
  type AutomationExecutionPort,
  type AutomationNotifySink
} from '@keeco/automation';
import {
  BoundSessionEntry,
  NativeAutomationExecution,
  openSqliteAutomationExecutionRecords
} from '@keeco/execution-plane';
import type {
  SessionService,
  SessionStore,
  SessionAdmissionStore,
  SessionDelegationStore
} from '@keeco/plugins/sessions';
import type { openLocalAgents } from './local-agents.js';
import {
  automationCreationSessions,
  automationProjectGuard,
  registerAutomationRoutes
} from './automations.js';
import type { SessionApplicationGuard } from './session-application-policy.js';

export async function openLocalAutomation(options: {
  controls?: RuntimePluginControls;
  composition: Pick<Composition, 'mount'>;
  app: FastifyInstance;
  context: Context;
  db: SqliteDatabase;
  agents: Awaited<ReturnType<typeof openLocalAgents>>;
  ledger: RunStore;
  agent(): Promise<AgentRunService | null>;
  principal(actor: AutomationActor): Promise<ExecutionPrincipal>;
  resolver(): ExecutionBindingAuthority | undefined;
  sessions: SessionService;
  store: SessionStore;
  sessionApplication: SessionApplicationGuard;
  admission: SessionAdmissionStore;
  questions: SessionDelegationStore;
  projects: Pick<
    import('@keeco/session').ProjectRepository,
    'sessionProjects' | 'withActiveProject'
  >;
  workspaceId: string;
  signals?: ReturnType<typeof automationSignals>;
  kick(): void;
  route(id: string): Promise<'bridge' | 'legacy' | 'unrouted'>;
  notify?: AutomationNotifySink;
}) {
  const entry = new BoundSessionEntry({
    sessions: options.sessions,
    store: options.store,
    admission: options.admission,
    ledger: options.ledger,
    questions: options.questions
  });
  const records = await openSqliteAutomationExecutionRecords(options.db);
  const store = await openSqliteAutomationStore(options.db, {
    project: async (run) => {
      const alias = await options.store.resolveAlias(run.tenantId, 'agent-execution', run.id);
      let sessionId = alias?.sessionId;
      if (!sessionId) {
        const record = await records.get(run.tenantId, run.id);
        if (record?.ownerUserId !== run.ownerUserId) return {};
        const execution = await options.ledger.getRun(record.nativeRunId);
        sessionId =
          execution?.tenantId === run.tenantId
            ? execution.input.sessionContext?.sessionId
            : undefined;
        if (
          !sessionId ||
          !(await options.store.listMemberships(run, sessionId)).some(
            (member) =>
              member.principalType === 'human' &&
              member.principalId === run.ownerUserId &&
              member.status === 'active'
          )
        )
          return {};
      }
      const questions = await options.questions.listQuestions(
        { tenantId: run.tenantId },
        sessionId
      );
      const pending =
        (
          await options.db.query(
            `SELECT 1 FROM agent_run_tool_approvals p JOIN agent_runs r ON r.id=p.run_id WHERE r.tenant_id=? AND r.session_id=? AND p.status='pending' AND p.expires_at>? LIMIT 1`,
            [run.tenantId, sessionId, new Date().toISOString()]
          )
        ).rows.length > 0;
      return {
        sessionId: sessionId,
        pendingInteraction:
          ['pending', 'running'].includes(run.status) &&
          (questions.some((q) => q.status === 'asked') || pending)
      };
    }
  });
  const resolver = {
    resolveForSubmission: async (
      ...args: Parameters<ExecutionBindingAuthority['resolveForSubmission']>
    ) => {
      await options.agent();
      const authority = options.resolver();
      if (!authority) throw new Error('automation_admission_unavailable');
      return authority.resolveForSubmission(...args);
    }
  };
  const resolveResources: ResolveAutomationResources = async (actor, refs, submission) => {
    const service = options.context.get('automation');
    if (!service) throw new AutomationError('automation_unavailable', 503, '自动化服务暂不可用。');
    const plugins = await service.selectResources(actor, refs);
    const principal = { ...(await options.principal(actor)), source: 'automation' as const };
    const result = await resolver.resolveForSubmission({
      submission,
      principal,
      scope: principal,
      plugins,
      agent: null,
      existing: null,
      includeConnectionTools: false
    });
    if (!result.ok)
      throw new AutomationError(
        result.reason,
        result.reason === 'missing_service' ? 503 : 409,
        result.reason === 'plugin_operation_revoked'
          ? '插件方案不可用，请检查插件和方案。'
          : '无法运行所选方案，请检查模型与授权。'
      );
    return result.binding;
  };
  const budgets = options.signals ? await openSqliteBudgetReservations(options.db) : null;
  const review =
    options.signals && budgets
      ? ownerReviewAutomation(sqliteAutomationSignalReader(options.db), options.signals, budgets)
      : null;
  const engine = async () => {
    const runs = await options.agent();
    if (!runs) throw new Error('automation_execution_unavailable');
    return new NativeAutomationExecution({
      ...review,
      records,
      sessionEntry: () => entry,
      ledger: options.ledger,
      runs,
      graphRuns: runs,
      resolver,
      resolveResources,
      lifecycle: options.agents.lifecycle,
      workspaceId: options.workspaceId,
      onAdmitted: options.kick,
      onProjected: options.kick,
      routeRun: (run) => options.route(run.id)
    });
  };
  const execution: AutomationExecutionPort = {
    prepare: async (work) => (await engine()).prepare(work),
    find: async (work) => (await engine()).find(work),
    start: async (work, prepared) => (await engine()).start(work, prepared),
    outcome: async (work) => (await engine()).outcome(work),
    cancel: async (run) => (await engine()).cancel(run)
  };
  const access = createAutomationAccess({
    lifecycle: options.agents.lifecycle,
    resolver,
    resolveResources,
    workspaceId: options.workspaceId
  });
  const notify = options.notify ? automationRunNotifier(options.notify) : null;
  const plugin = createAutomationPlugin({
    authorize: access.checkExecution,
    store,
    execution,
    ...(notify
      ? {
          onRunSettled: async (settled) => {
            if (!review || (await review.allowNotification(settled))) await notify(settled);
          }
        }
      : {}),
    onError: (error) =>
      options.app.log.warn(
        { err: error },
        'automation pass failed; persisted work remains recoverable'
      )
  });
  const fiber = await options.composition.mount({
    name: '@keeco/plugins/automation',
    plugin: options.controls?.wrap('keeco.automation', plugin) ?? plugin,
    projection: automationProjection
  });
  const service = options.context.automation;
  options.app.addHook('onClose', () => fiber.dispose());
  registerAutomationRoutes(options.app, {
    withActiveProject: automationProjectGuard(options.projects),
    creationSessions: automationCreationSessions({
      sessions: options.store,
      runs: options.ledger,
      application: options.sessionApplication,
      async readKeys(actor, taskIds) {
        const { rows } = await options.db.query(
          `SELECT task_id, idempotency_key FROM automation_write_receipts
           WHERE tenant_id=? AND owner_user_id=? AND task_id IN (SELECT value FROM json_each(?))
             AND idempotency_key LIKE '%:%'`,
          [actor.tenantId, actor.userId, JSON.stringify(taskIds)]
        );
        return rows.map((row) => ({
          taskId: String(row.task_id),
          writeKey: String(row.idempotency_key)
        }));
      }
    }),
    currentService: () => options.context.get('automation') ?? null,
    resolveActor: (request) =>
      request.localActor
        ? { tenantId: request.localActor.tenantId, userId: request.localActor.userId }
        : null
  });
  return {
    service,
    store,
    execution,
    entry,
    tools: createSessionAutomationTools({
      sessionProjects: (actor, ids) => options.projects.sessionProjects(actor, ids),
      service: () => options.context.get('automation') ?? null,
      lifecycle: options.agents.lifecycle,
      resolver,
      resolveResources,
      workspaceId: options.workspaceId
    })
  };
}
