import { recordedResultProducts } from '@keeco/plugins/composition/recorded-results';
import { verifiedProjectCases } from './capability-projects.js';
import { openCodingDelivery, verifyLocalCodingFinish } from './local-coding-finish.js';
import { HarnessError } from '@keeco/harness/runtime/types';
import { localSessionDeliveryAccess } from './local-session-delivery-access.js';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type { Context } from '@keeco/cordis';
import { sqliteEngine, type SqliteDatabase } from '@keeco/storage';
import type { ArtifactService } from '@keeco/artifacts';
import type { DocumentStore } from '@keeco/document';
import {
  SessionResources,
  readingPositionOf,
  contentVisible,
  SessionDelivery,
  createArtifactExportChannel,
  type SessionDeliveryStore,
  SessionDelegation,
  SessionDelegationPump,
  SessionFork,
  SessionParticipants,
  SessionGoalContinuation,
  type SessionStore,
  type SessionAdmissionStore,
  type SessionContextService,
  type SessionDelegationStore,
  type SessionService,
  type SessionExecutionPort,
  type SessionResourceStore,
  type GoalCalendarObserver,
  type SessionGoalStore
} from '@keeco/session';
import { createGenuiPlugin, SqlGenuiStore, createGenuiActionHandlers } from '@keeco/genui';
import {
  DeliveryReminder,
  SessionResourceAuthority,
  createGoalCompletionPreflight,
  DocumentStoreRevisionSource,
  SessionArtifacts,
  SqlSavingCallSource,
  sessionDeliveryChecks,
  type DocumentDisplayNameSource
} from '@keeco/execution-plane';
import { SqlSessionMemoryStore, registerSessionMemoryPortRoutes } from './session-memory.js';
import { createSessionDocumentChangePort } from './session-document-changes.js';
import type { ProductDomains } from './shared-domains.js';
import { applyGenuiSchema, applySessionMemorySchema } from '@keeco/local-schema';

/** Same Session/GenUI services and HTTP adapters as the PostgreSQL root. */
export async function openLocalSessionCapabilities(options: {
  /** Where the host mounts the session capability routes. */
  routes: ProductDomains['sessionCapabilities'];
  projectFiles?: import('./peer-session-project-files.js').PeerSessionProjectFiles;
  codingRoot(
    actor: { tenantId: string; userId: string },
    sessionId: string
  ): Promise<string | null>;
  app: FastifyInstance;
  context: Context;
  db: SqliteDatabase;
  store: SessionStore & SessionGoalStore;
  admission: SessionAdmissionStore;
  sessionContext: Pick<SessionContextService, 'forkContext'>;
  delegations: SessionDelegationStore;
  resourceStore: SessionResourceStore & SessionDeliveryStore;
  sessions: SessionService;
  observeCalendar?: GoalCalendarObserver;
  execution: SessionExecutionPort;
  runs(): Pick<
    import('@keeco/agent-runtime').RunStore,
    'getRun' | 'listNativeToolResults' | 'revalidateSessionRun'
  >;
  permissions():
    Pick<import('@keeco/execution-plane').CapabilityPermissions, 'assertCall'> | undefined;
  artifacts: ArtifactService;
  documents?: DocumentStore;
  /** The file catalog's live document names; a rename never rewrites a revision. */
  documentNames?: DocumentDisplayNameSource;
  documentAccess: import('@keeco/document').DocumentConsumerGuard;
  workspaceId: string;
  authorityCeiling: import('./sessions.js').SessionAuthorityCeilingProvider;
  budgetReservations?: import('@keeco/quota').BudgetReservationStore;
  remote?: import('@keeco/session').SessionRemoteDelegationPort;
  kick(): void;
}) {
  const { app, db, context, store, workspaceId } = options;
  await applySessionMemorySchema(db);
  registerSessionMemoryPortRoutes(app, {
    store: new SqlSessionMemoryStore(sqliteEngine(db)),
    resolveActor: (request) => request.localActor
  });
  const fiber = context.plugin(createGenuiPlugin());
  await fiber;
  app.addHook('onClose', () => fiber.dispose());
  await applyGenuiSchema(db);
  const surfaces = new SqlGenuiStore(sqliteEngine(db));
  const authority = new SessionResourceAuthority(
    {
      artifacts: options.artifacts,
      ...(options.documents
        ? {
            documents: new DocumentStoreRevisionSource(
              options.documents,
              true,
              options.documentNames
            )
          }
        : {})
    },
    options.documentAccess
  );
  // Internal receipt verification consumes exact stored facts, never document bytes.
  const receiptAuthority = new SessionResourceAuthority({
    ...(options.documents
      ? {
          documents: new DocumentStoreRevisionSource(options.documents, true, options.documentNames)
        }
      : {})
  });
  const delivery = new SessionDelivery({
    withAccess: localSessionDeliveryAccess(db),
    store,
    deliveries: options.resourceStore,
    authority,
    channels: new Map([
      [
        'export',
        createArtifactExportChannel({
          authority,
          artifacts: {
            retryRetiredPublication: async (input) => {
              const { record } = await options.artifacts.retryRetiredPublication(input);
              if (record.digest === null || record.status !== 'available')
                throw new Error('delivery_artifact_unavailable');
              return { record: { id: record.id, digest: record.digest, status: record.status } };
            },
            put: async (input) => {
              const { record } = await options.artifacts.put(input);
              if (record.digest === null || record.status !== 'available')
                throw new Error('delivery_artifact_unavailable');
              return { record: { id: record.id, digest: record.digest, status: record.status } };
            }
          }
        })
      ]
    ])
  });
  const resources = new SessionResources({
    store,
    resources: options.resourceStore,
    authority
  });
  const delegations = new SessionDelegation({
    store,
    delegations: options.delegations,
    admission: options.admission,
    sessions: options.sessions,
    execution: options.execution,
    ...(options.remote ? { remote: options.remote } : {})
  });
  const fork = new SessionFork({
    store,
    turnContext: (scope, sessionId, position, at) =>
      options.sessionContext.forkContext(scope, sessionId, position, at)
  });
  const goals = new SessionGoalContinuation({
    store,
    goals: store,
    ...(options.observeCalendar ? { observeCalendar: options.observeCalendar } : {}),
    sessions: options.sessions
  });
  const pump = new SessionDelegationPump({
    delegations,
    store: options.delegations,
    workspaceId,
    onError: (sessionId, error) =>
      app.log.warn({ err: error, sessionId }, 'session delegation recovery failed')
  });
  const genui = context.genui;
  genui.interactions.bind({ questions: delegations });
  genui.bindSession({
    store,
    surfaces,
    provenance: async (scope, sessionId, callId) => {
      const row = (
        await db.query(
          `SELECT r.input FROM agent_runs r WHERE r.tenant_id=? AND r.session_id=? AND (
        EXISTS(SELECT 1 FROM agent_calls c WHERE c.run_id=r.id AND c.id=?) OR
        EXISTS(SELECT 1 FROM agent_call_correlations c WHERE c.run_id=r.id AND c.call_id=?))`,
          [scope.tenantId, sessionId, callId, callId]
        )
      ).rows[0];
      const value = row
        ? (JSON.parse(String(row.input)) as {
            sessionContext?: { sourceInputSeq?: number; answeringInputSeq?: number };
          })
        : null;
      const origin = value?.sessionContext;
      return origin?.sourceInputSeq
        ? {
            sourceInputSeq: origin.sourceInputSeq,
            ...(origin.answeringInputSeq ? { answeringInputSeq: origin.answeringInputSeq } : {})
          }
        : null;
    },
    handlers: createGenuiActionHandlers({
      sessions: options.sessions,
      questions: delegations,
      store,
      resources,
      fork,
      delivery: () => delivery,
      documentAccess: async (action, phase, work) => {
        const token = action.idempotencyKey.startsWith('surface-action:')
          ? action.idempotencyKey.slice('surface-action:'.length)
          : '';
        const validate = async () => {
          if (!token || action.actor.type !== 'human')
            throw new Error('document_surface_human_required');
          const scope = { tenantId: action.tenantId },
            surface = await surfaces.getSurface(scope, action.surfaceId),
            intent = await surfaces.getActionIntent(scope, token);
          const session = await store.getSession(scope, action.sessionId),
            members = await store.listMemberships(scope, action.sessionId);
          const position = session
            ? readingPositionOf(session, members, 'human', action.actor.id)
            : null;
          const admitted = surface?.actions.find(
            (entry) => entry.actionToken === token && entry.actionKey === action.actionKey
          );
          if (
            !surface ||
            surface.sessionId !== action.sessionId ||
            !admitted ||
            !intent ||
            intent.sessionId !== action.sessionId ||
            intent.surfaceId !== action.surfaceId ||
            intent.actionKey !== action.actionKey ||
            !isDeepStrictEqual(intent.draftParams, {
              actor: action.actor,
              params: action.params
            }) ||
            !position ||
            !contentVisible(
              position,
              surface.audience ?? 'members',
              surface.sourceInputSeq ?? null
            ) ||
            (phase === 'commit' &&
              (session?.lifecycle !== 'open' ||
                new Date(admitted.expiresAt).getTime() <= Date.now()))
          )
            throw new Error('document_surface_authorization_changed');
        };
        await validate();
        const [session, membership, surface, intent] = await Promise.all([
          db.query(
            'SELECT policy_revision,stop_epoch,lifecycle FROM sessions WHERE tenant_id=? AND id=?',
            [action.tenantId, action.sessionId]
          ),
          db.query(
            "SELECT policy_revision,role,status,history_from_input_seq FROM session_memberships WHERE tenant_id=? AND session_id=? AND principal_type='human' AND principal_id=?",
            [action.tenantId, action.sessionId, action.actor.id]
          ),
          db.query(
            'SELECT session_id,audience,source_input_seq,actions FROM session_surfaces WHERE tenant_id=? AND surface_id=?',
            [action.tenantId, action.surfaceId]
          ),
          db.query(
            'SELECT session_id,surface_id,action_key,draft_params FROM surface_action_executions WHERE tenant_id=? AND action_token=?',
            [action.tenantId, token]
          )
        ]);
        const s = session.rows[0],
          m = membership.rows[0],
          f = surface.rows[0],
          i = intent.rows[0];
        if (!s || !m || !f || !i) throw new Error('document_surface_proof_required');
        return db.withCommitGuard(
          [
            {
              sql: 'SELECT id FROM sessions WHERE tenant_id=? AND id=? AND policy_revision=? AND stop_epoch=? AND lifecycle=?',
              params: [
                action.tenantId,
                action.sessionId,
                Number(s.policy_revision),
                Number(s.stop_epoch),
                String(s.lifecycle)
              ],
              expectRows: 1
            },
            {
              sql: "SELECT id FROM session_memberships WHERE tenant_id=? AND session_id=? AND principal_type='human' AND principal_id=? AND policy_revision=? AND role=? AND status=? AND history_from_input_seq IS ?",
              params: [
                action.tenantId,
                action.sessionId,
                action.actor.id,
                Number(m.policy_revision),
                String(m.role),
                String(m.status),
                m.history_from_input_seq === null ? null : Number(m.history_from_input_seq)
              ],
              expectRows: 1
            },
            {
              sql: 'SELECT surface_id FROM session_surfaces WHERE tenant_id=? AND surface_id=? AND session_id=? AND audience=? AND source_input_seq IS ? AND actions=?',
              params: [
                action.tenantId,
                action.surfaceId,
                f.session_id!,
                f.audience!,
                f.source_input_seq ?? null,
                f.actions!
              ],
              expectRows: 1
            },
            {
              sql: 'SELECT action_token FROM surface_action_executions WHERE tenant_id=? AND action_token=? AND session_id=? AND surface_id=? AND action_key=? AND draft_params=?',
              params: [
                action.tenantId,
                token,
                i.session_id!,
                i.surface_id!,
                i.action_key!,
                i.draft_params!
              ],
              expectRows: 1
            }
          ],
          () =>
            options.documentAccess(
              { tenantId: action.tenantId, userId: action.actor.id },
              'edit',
              validate,
              work
            )
        );
      },
      ...(options.documents
        ? { documents: createSessionDocumentChangePort(options.documents) }
        : {}),
      workspaceId
    })
  });
  options.routes({
    genui,
    members: { participants: new SessionParticipants({ store }), fork, delegation: delegations },
    surfaces: {
      resources,
      delivery,
      ...(options.projectFiles ? { projectFiles: options.projectFiles } : {})
    },
    goals: {
      goals,
      calendarWatchAvailable: Boolean(options.observeCalendar),
      authorityCeiling: options.authorityCeiling,
      ...(options.budgetReservations ? { budgetReservations: options.budgetReservations } : {}),
      admission: options.admission,
      kick: options.kick
    }
  });
  async function beforeCodingFinish(
    run: import('@keeco/agent-runtime').RunRecord,
    checks: import('@keeco/plugins/composition/libraries/evidence/ports').SessionFinishChecks
  ) {
    const sessionId = run.input.sessionContext?.sessionId,
      principal = run.input.principal;
    if (!sessionId || principal?.subject.kind !== 'user') return;
    const actor = { tenantId: run.tenantId, userId: principal.subject.id };
    const rootId = await options.codingRoot(actor, sessionId);
    if (!rootId) {
      if (checks.editPaths.length)
        throw new HarnessError(
          'No authorized local folder for the planned saves. Check the workspace and revise the plan if needed.',
          'DISPATCH_REFUSED'
        );
      return;
    }
    await verifyLocalCodingFinish(
      db,
      context.get('workspaceExecution'),
      actor,
      rootId,
      sessionId,
      run.id,
      checks,
      context.get('workspaceFiles'),
      () =>
        verifiedProjectCases(run, rootId, {
          folders: context.get('localProjectFolders'),
          files: context.get('workspaceFiles'),
          runs: options.runs(),
          permissions: options.permissions()
        })
    );
    if ((await options.codingRoot(actor, sessionId)) !== rootId)
      throw new HarnessError(
        'The active workspace changed during verification. Review the current folder.',
        'DISPATCH_REFUSED'
      );
  }
  return {
    beforeCodingFinish,
    deliveryReminder: new DeliveryReminder(
      { getRun: (id) => options.runs().getRun(id) },
      [
        ...sessionDeliveryChecks(() => options.runs(), sqliteEngine(db)),
        (run) => openCodingDelivery(db, run, () => beforeCodingFinish(run, { editPaths: [] }))
      ],
      (error, runId) => app.log.warn({ err: error, runId }, 'Delivery check failed')
    ),
    goalCompletionPreflight: createGoalCompletionPreflight({
      admission: options.admission,
      goals: store
    }),
    surfaces,
    resources,
    delivery,
    delegations,
    genui,
    artifacts: new SessionArtifacts(
      resources,
      { describe: (input) => receiptAuthority.describe(input) },
      new SqlSavingCallSource(sqliteEngine(db)),
      recordedResultProducts
    ),
    async recover() {
      await pump.pump();
      await goals.wakeDue(50);
      await delivery.recoverPending(50);
      await genui.recoverPending(100);
    }
  };
}
