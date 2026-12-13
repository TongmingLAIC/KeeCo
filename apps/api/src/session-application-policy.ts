import { shippedPermissionDefinitions } from '@keeco/plugins/composition';
import type { CapabilityPermissions } from '@keeco/execution-plane';
import type { SessionTitleSourceFact } from '@keeco/execution-plane';
import type { SessionTitleResult } from '@keeco/plugins/sessions';
import { derivationSourceAllowed, readingPositionOf } from '@keeco/plugins/sessions';
import type { SqliteStatement } from '@keeco/storage';
import { PluginUnavailableError } from './plugin-errors.js';

export const SESSION_APPLICATION_PERMISSIONS = [
  'sessions.read',
  'sessions.create',
  'sessions.send',
  'sessions.manage',
  'sessions.files.read',
  'sessions.files.write'
] as const;
export type SessionApplicationPermission = (typeof SESSION_APPLICATION_PERMISSIONS)[number];

export const sessionApplicationDefinitions = shippedPermissionDefinitions('desktop').sessions ?? [];

export interface SessionApplicationPrincipal {
  readonly tenantId: string;
  readonly userId: string;
}

/**
 * Current-application authorization for the Sessions builtin (task-8 §4).
 * The principal is only ever the original route identity (resolveActor /
 * trusted request evidence); the adapter owns no authority of its own. Resource membership is checked by the Session owner independently.
 */
export interface SessionApplicationGuard {
  withPermissions<T>(
    principal: SessionApplicationPrincipal,
    permissions: readonly SessionApplicationPermission[],
    task: () => Promise<T>
  ): Promise<T>;
}

export interface SessionHttpApplication {
  application?: SessionApplicationGuard;
  applicationForRequest?: (request: import('fastify').FastifyRequest) => SessionApplicationGuard;
}

export class SessionApplicationUnavailable extends Error {
  readonly statusCode = 503;
  readonly applicationPublicMessage = '会话插件暂不可用，请在插件中心查看状态。';
  constructor() {
    super('session_application_unavailable');
  }
}

export const sessionApplicationFor = (
  host: SessionHttpApplication,
  request: import('fastify').FastifyRequest
): SessionApplicationGuard =>
  host.applicationForRequest?.(request) ??
  host.application ?? {
    async withPermissions() {
      throw new SessionApplicationUnavailable();
    }
  };

/**
 * Adapter over the original capability authority: each listed permission is
 * checked against the live application policy (deny throws the shared 403),
 * and the task runs nested under every policy guard so a revoke during the
 * awaited work still fences the final commit.
 */
export const sessionApplicationGuardOf = (
  permissions: Pick<CapabilityPermissions, 'withApplicationPolicy'>
): SessionApplicationGuard => ({
  async withPermissions<T>(
    principal: SessionApplicationPrincipal,
    required: readonly SessionApplicationPermission[],
    task: () => Promise<T>
  ) {
    if (!required.length) return task();
    const guarded = required.reduceRight(
      (inner: () => Promise<unknown>, permission: SessionApplicationPermission) => () =>
        permissions.withApplicationPolicy(principal.userId, permission, () => inner()),
      async () => task()
    );
    return guarded() as Promise<T>;
  }
});

/** Shared 403 failure shape for the session route files. */
export interface SessionApplicationFailure {
  readonly status: 403 | 503;
  readonly code: 'session_application_denied' | 'session_application_unavailable';
  readonly message: string;
}

/**
 * Maps only the application-policy deny (its public message travels on the
 * thrown error). Any other error keeps its original propagation path.
 */
export const sessionApplicationFailureOf = (error: unknown): SessionApplicationFailure | null => {
  if (error instanceof PluginUnavailableError)
    return {
      status: 503,
      code: 'session_application_unavailable',
      message: error.pluginPublicMessage
    };
  if (
    error instanceof SessionApplicationUnavailable ||
    (error instanceof Error && error.message === 'application_policy_unavailable')
  )
    return {
      status: 503,
      code: 'session_application_unavailable',
      message:
        error instanceof SessionApplicationUnavailable
          ? error.applicationPublicMessage
          : '会话权限服务不可用。'
    };
  if (!(error instanceof Error)) return null;
  const capability = (error as { applicationCapability?: unknown }).applicationCapability;
  if (typeof capability === 'string' && !capability.startsWith('sessions.')) return null;
  const message = (error as { applicationPublicMessage?: unknown }).applicationPublicMessage;
  if (typeof message !== 'string' || !message) return null;
  return { status: 403, code: 'session_application_denied', message };
};

/**
 * Task8 §4 / root-consumer note 7: background title work outlives its
 * accepting request, so a model dispatch refusal is an honest "no title this
 * round", not a crash and never a retry. Thrown at the FINAL dispatch seam
 * (LocalConnectedModels.completeText beforeDispatch / governed generate
 * beforeDispatch), which fires after credential and model resolution —
 * exactly the awaits a revoke can land inside.
 */
export class SessionTitleDispatchRefused extends Error {
  constructor() {
    super('session_title_dispatch_denied');
    this.name = 'SessionTitleDispatchRefused';
  }
}

/** The session facts the dispatch guard needs — the ONE Session authority. */
export type SessionSourceAccessStore = Pick<
  import('@keeco/plugins/sessions').SessionStore,
  'getSession' | 'listMemberships'
>;

/** Input of the dispatch guard: the ORIGINAL initiating user and the actual prompt provenance. */
export interface SessionTitleDispatchInput {
  readonly tenantId: string;
  readonly userId: string;
  readonly sourceSessionId: string;
  readonly sourceEvidence: {
    readonly inputs: readonly SessionTitleSourceFact[];
    readonly output: SessionTitleSourceFact | null;
  };
}

/**
 * The original source rows the derived reading position consumed (2026-11-01
 * root decision). Membership mutations bump sessions.policy_revision; the
 * no-boundary history fallback reads session.nextInputSeq; the derivation
 * also consumed lifecycle and the member row's own boundary columns. These
 * are exactly the columns `sessionTitleSourceSnapshotStatements` freezes.
 */
export interface SessionTitleSourceSnapshot {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly lifecycle: string;
  readonly policyRevision: number;
  readonly nextInputSeq: number;
  readonly member: {
    readonly principalId: string;
    readonly role: string;
    readonly historyGrant: boolean;
    readonly historyFromInputSeq: number | null;
  } | null;
}

/**
 * Original-row predicates for one source snapshot, over the SAME sessions /
 * session_memberships tables the store reads and mutates (the
 * local-meeting-audio guard pattern). Equality on policy_revision freezes
 * every membership mutation (each bumps it); equality on next_input_seq
 * freezes the history-head fallback; the member row predicate freezes the
 * exact boundary columns readingPositionOf consumed. A mismatch at any
 * enlisted fence is an honest refusal, never a stale authorization.
 */
export const sessionTitleSourceSnapshotStatements = (
  snapshot: SessionTitleSourceSnapshot
): readonly SqliteStatement[] => [
  {
    sql: 'SELECT 1 FROM sessions WHERE id=? AND tenant_id=? AND lifecycle=? AND policy_revision=? AND next_input_seq=?',
    params: [
      snapshot.sessionId,
      snapshot.tenantId,
      snapshot.lifecycle,
      snapshot.policyRevision,
      snapshot.nextInputSeq
    ],
    expectRows: 1
  },
  ...(snapshot.member
    ? [
        {
          sql: "SELECT 1 FROM session_memberships WHERE session_id=? AND tenant_id=? AND principal_type='human' AND principal_id=? AND status='active' AND role=? AND history_grant=? AND history_from_input_seq IS ?",
          params: [
            snapshot.sessionId,
            snapshot.tenantId,
            snapshot.member.principalId,
            snapshot.member.role,
            snapshot.member.historyGrant ? 1 : 0,
            snapshot.member.historyFromInputSeq
          ],
          expectRows: 1
        }
      ]
    : [])
];

/**
 * Fresh background-dispatch authorization for the ORIGINAL initiating user
 * (task-8 §4, root-consumer notes 7+9): the live application permission AND
 * the current source reading position, evaluated over the provenance of EVERY
 * content line the prompt actually carries — through the original US08
 * predicates (readingPositionOf + derivationSourceAllowed), so a current
 * member with a narrowed history floor cannot authorize older prompt content
 * and missing provenance fails closed. The application-policy interval stays
 * open across the awaited source reads (a revoke that lands mid-read trips
 * the retained policy predicate), and the optional read-consumer interval
 * rechecks those retained predicates atomically before disclosure — never
 * around the external model request. The source rows the derivation consumed
 * are also enlisted as withCommitGuard predicates (2026-11-01 root decision),
 * so the final fence rechecks the SOURCE state too: a membership or history
 * change landing between the source read and that fence is a refusal, not a
 * stale authorization.
 */
export const createSessionTitleDispatchGuard = (options: {
  permissions?: Pick<CapabilityPermissions, 'withApplicationPolicy'>;
  store?: SessionSourceAccessStore;
  /** SqliteDatabase.withReadConsumerGuard: retained predicates rechecked at interval end. */
  readInterval?: <T>(task: () => Promise<T>) => Promise<T>;
  /** Local composition: original-row snapshot statements for the read source. */
  snapshotStatements?: (snapshot: SessionTitleSourceSnapshot) => readonly SqliteStatement[];
  /** Local composition: SqliteDatabase.withCommitGuard — enlists statements as
   * active/retained predicates inside the current read interval. */
  enlistStatements?: <T>(
    statements: readonly SqliteStatement[],
    task: () => Promise<T>
  ) => Promise<T>;
}) => {
  /** Policy-fence failures inside this authorization interval (guard statements
   * run in the same worker transaction as the source reads) mean the policy
   * changed during evaluation — an honest refusal, never a crash or retry. */
  const refusalOf = (error: unknown): boolean =>
    error instanceof SessionTitleDispatchRefused ||
    !!sessionApplicationFailureOf(error) ||
    (error instanceof Error && error.message === 'sqlite_compare_and_swap_failed');

  const evaluate = async (
    input: SessionTitleDispatchInput
  ): Promise<readonly SqliteStatement[]> => {
    const sources = async (): Promise<readonly SqliteStatement[]> => {
      if (!options.store) return [];
      const scope = { tenantId: input.tenantId };
      const session = await options.store.getSession(scope, input.sourceSessionId);
      if (!session || session.lifecycle === 'tombstoned') throw new SessionTitleDispatchRefused();
      const memberships = await options.store.listMemberships(scope, input.sourceSessionId);
      const member =
        memberships.find(
          (row) =>
            row.principalType === 'human' &&
            row.principalId === input.userId &&
            row.status === 'active'
        ) ?? null;
      const position = readingPositionOf(session, memberships, 'human', input.userId);
      if (!position) throw new SessionTitleDispatchRefused();
      const facts = [
        ...input.sourceEvidence.inputs,
        ...(input.sourceEvidence.output ? [input.sourceEvidence.output] : [])
      ];
      // A title is members-visible session metadata: the model-context gate
      // with the session-default output audience. No facts = no provenance at
      // all: fail closed rather than guess.
      if (!facts.length) throw new SessionTitleDispatchRefused();
      for (const fact of facts) {
        if (!derivationSourceAllowed(position, 'members', fact.audience, fact.inputSeq))
          throw new SessionTitleDispatchRefused();
      }
      if (!options.snapshotStatements || !options.enlistStatements) return [];
      const statements = options.snapshotStatements({
        tenantId: input.tenantId,
        sessionId: input.sourceSessionId,
        lifecycle: session.lifecycle,
        policyRevision: session.policyRevision,
        nextInputSeq: session.nextInputSeq,
        member: member
          ? {
              principalId: member.principalId,
              role: member.role,
              historyGrant: member.historyGrant,
              historyFromInputSeq: member.historyFromInputSeq ?? null
            }
          : null
      });
      // Enlist INSIDE the read interval: the retained set now carries the
      // source snapshot alongside the application predicate, and the final
      // fence rechecks them atomically. This is an enlistment, not another
      // sequential check.
      await options.enlistStatements(statements, async () => undefined);
      return statements;
    };
    if (!options.permissions) return sources();
    try {
      return await options.permissions.withApplicationPolicy(
        input.userId,
        'sessions.read',
        sources
      );
    } catch (error) {
      if (refusalOf(error)) throw new SessionTitleDispatchRefused();
      throw error;
    }
  };

  const authorize = async (
    input: SessionTitleDispatchInput
  ): Promise<readonly SqliteStatement[]> => {
    if (!options.readInterval) return evaluate(input);
    try {
      return await options.readInterval(() => evaluate(input));
    } catch (error) {
      if (refusalOf(error)) throw new SessionTitleDispatchRefused();
      throw error;
    }
  };

  const denied = async (input: SessionTitleDispatchInput): Promise<boolean> => {
    try {
      await authorize(input);
      return false;
    } catch (error) {
      if (error instanceof SessionTitleDispatchRefused) return true;
      throw error;
    }
  };
  /** Throws exactly the dispatch refusal at the seam; nothing else changes. */
  const assert = async (input: SessionTitleDispatchInput): Promise<void> => {
    await authorize(input);
  };
  return { denied, assert, authorize };
};

/**
 * A dispatch refusal is an honest no-title round: map it to null at the model
 * callback boundary. Every other error keeps its original propagation.
 */
export const withSessionTitleDispatchRefusal = async <T>(
  task: () => Promise<T>
): Promise<T | null> => {
  try {
    return await task();
  } catch (error) {
    if (error instanceof SessionTitleDispatchRefused) return null;
    throw error;
  }
};

/**
 * The one rename wrapper for background title work: a FRESH sessions.manage
 * interval around the original SessionTitles.rename, for the original
 * initiating actor. An application deny maps to the refused outcome — no
 * rename fact, no title change; other errors propagate to the job's onError.
 */
export const sessionTitleRenameOf = (
  permissions: Pick<CapabilityPermissions, 'withApplicationPolicy'> | undefined,
  titles: Pick<import('@keeco/plugins/sessions').SessionTitles, 'rename'>
): Pick<import('@keeco/plugins/sessions').SessionTitles, 'rename'> => ({
  rename: (scope, actor, sessionId, request) => {
    if (!permissions) return titles.rename(scope, actor, sessionId, request);
    return permissions
      .withApplicationPolicy(actor.id, 'sessions.manage', () =>
        titles.rename(scope, actor, sessionId, request)
      )
      .catch((error: unknown) => {
        const application = sessionApplicationFailureOf(error);
        if (application)
          return {
            outcome: 'refused',
            code: 'permission_denied',
            message: application.message
          } as const;
        throw error;
      });
  }
});

/**
 * The one publication boundary for background title work (2026-11-01 root
 * decision): after the model await, the derived title is published only
 * through a FRESH read+source authorization (the dispatch guard's own
 * evaluation, for the original initiating user and the actual source
 * evidence) and then the original rename commit — wrapped so the SAME guard
 * intervals fence the write itself: the fresh application read interval
 * outside, the enlisted source snapshot and the manage interval (from
 * sessionTitleRenameOf) active across the rename statements in one worker
 * transaction. A revoke or membership/history change that lands between the
 * authorization and the commit trips those predicates and the CAS fails: an
 * honest no-title round (null), never a retry. A commit that already
 * succeeded is never rolled back; late authorized human edits stay protected
 * by the rename's own expectedTitle/CAS.
 */
export const sessionTitlePublicationOf = (options: {
  permissions: Pick<CapabilityPermissions, 'withApplicationPolicy'>;
  dispatch: { authorize(input: SessionTitleDispatchInput): Promise<readonly SqliteStatement[]> };
  enlist?: <T>(statements: readonly SqliteStatement[], task: () => Promise<T>) => Promise<T>;
}) => {
  const refusal = (error: unknown): boolean =>
    error instanceof SessionTitleDispatchRefused ||
    (error instanceof Error && error.message === 'sqlite_compare_and_swap_failed');
  return async (input: {
    readonly scope: { readonly tenantId: string };
    readonly sessionId: string;
    readonly principalUserId: string;
    readonly sourceEvidence: SessionTitleDispatchInput['sourceEvidence'];
    readonly commit: () => Promise<SessionTitleResult | null>;
  }): Promise<SessionTitleResult | null> => {
    try {
      const guards = await options.dispatch.authorize({
        tenantId: input.scope.tenantId,
        userId: input.principalUserId,
        sourceSessionId: input.sessionId,
        sourceEvidence: input.sourceEvidence
      });
      if (!guards.length) return input.commit();
      const enlist = options.enlist;
      if (!enlist) return input.commit();
      return await options.permissions.withApplicationPolicy(
        input.principalUserId,
        'sessions.read',
        () => enlist(guards, input.commit)
      );
    } catch (error) {
      if (refusal(error)) return null;
      throw error;
    }
  };
};
