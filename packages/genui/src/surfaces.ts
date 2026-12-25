import { randomBytes } from 'node:crypto';
import { canonicalJson as canonicalActionParams } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import {
  sessionSurfaceSchema,
  surfaceFormErrors,
  surfaceActionRequestSchema,
  type SessionSurface,
  type SurfaceActionRequest,
  type SurfaceActionResult
} from '@keeco/contracts';
import type { SessionActorRef } from '@keeco/session';
import { effectiveRole, roleAllows } from '@keeco/session';
import { contentVisible, readingPositionOf } from '@keeco/session';
import { validateA2uiJsonl } from './a2ui.js';
import type { SessionStore, SessionTenantScope } from '@keeco/session';

const historicalPromptRenderers = new Set(['companion.prompt', 'genui:user.prompt@1.0.0']);

/**
 * US09 surfaces (contract §8.2/§12.4): whitelisted component schemas only —
 * `unknown` degrades to a readable table/text, never arbitrary HTML and
 * never a blank screen. Actions are admitted SERVER-side at publish time
 * with short-lived tokens; one token executes at most one action
 * idempotently, and a data-revision mismatch is a CONFLICT that keeps the
 * caller's draft (409 保留) for resubmission against the fresh revision.
 * Recovery never restores old grants: expiry and consumption are absolute.
 */

export interface SurfaceActionAdmission {
  actionKey: string;
  label: string;
  /** Lifetime window for the token (ms); short-lived by contract. */
  ttlMs: number;
}

export interface SurfaceActionHandlerInput {
  /** The downstream handler MUST deduplicate effects with this stable key. */
  idempotencyKey: string;
  tenantId: string;
  sessionId: string;
  surfaceId: string;
  actionKey: string;
  params: Record<string, unknown>;
  actor: SessionActorRef;
}
export interface SurfaceActionHandler {
  (input: SurfaceActionHandlerInput): Promise<{ inputRef: string } | { error: string }>;
  /** Read the effect authority before considering a retry. */
  reconcile?(input: SurfaceActionHandlerInput): Promise<{ inputRef: string } | null>;
  /** The effect owner binds this exact key before effects; never assumed. */
  replaySafe?: boolean;
}

export interface SurfaceActionClaim {
  tenantId: string;
  sessionId: string;
  surfaceId: string;
  actionToken: string;
  actionKey: string;
  baseDataRevision: number;
  draftParams: Record<string, unknown>;
  now: Date;
}
export interface GenuiStore {
  /** Backend allocation keyed by execution provenance; call identifiers are not entity IDs. */
  surfaceIdFor(scope: SessionTenantScope, sessionId: string, sourceCallId: string): Promise<string>;
  markActionProjected(scope: SessionTenantScope, actionToken: string, now: Date): Promise<void>;
  getActionIntent(
    scope: SessionTenantScope,
    actionToken: string
  ): Promise<SurfaceActionClaim | null>;
  /** Reserve a bounded recovery batch, with a grace period for active requests. */
  claimPendingActions(now: Date, limit: number): Promise<SurfaceActionClaim[]>;
  /** Reserve the data revision and immutable action intent before any effect. */
  claimAction(input: SurfaceActionClaim): Promise<'claimed' | 'conflict' | 'rejected'>;
  insertSurface(row: {
    surfaceId: string;
    tenantId: string;
    sessionId: string;
    schemaVersion: number;
    rendererKey: string;
    dataRevision: number;
    components: SessionSurface['components'];
    sourceCallId?: string;
    sourceInputSeq?: number;
    answeringInputSeq?: number;
    audience?: SessionSurface['audience'];
    actions: SessionSurface['actions'];
    now: Date;
  }): Promise<SessionSurface>;
  getSurface(scope: SessionTenantScope, surfaceId: string): Promise<SessionSurface | null>;
  bumpRevision(
    scope: SessionTenantScope,
    surfaceId: string,
    now: Date
  ): Promise<SessionSurface | null>;
  recordExecution(row: {
    actionToken: string;
    tenantId: string;
    sessionId: string;
    surfaceId: string;
    actionKey: string;
    draftParams: Record<string, unknown> | null;
    baseDataRevision: number;
    outcome: SurfaceActionResult['outcome'];
    inputRef?: string;
    now: Date;
  }): Promise<'inserted' | 'exists'>;
  getExecution(
    scope: SessionTenantScope,
    actionToken: string
  ): Promise<{ outcome: SurfaceActionResult['outcome']; inputRef?: string } | null>;
}

export type PublishResult =
  | { outcome: 'published'; surface: SessionSurface }
  | {
      outcome: 'refused';
      code: 'session_not_found' | 'permission_denied' | 'invalid_request';
      message: string;
    };

export class GenuiSurfaces {
  private readonly store: SessionStore;
  private readonly surfaces: GenuiStore;
  /** Composition-injected action executors; unknown keys are not admitted. */
  private readonly handlers: ReadonlyMap<string, SurfaceActionHandler>;
  private readonly now: () => Date;
  private readonly provenance?:
    | ((
        scope: SessionTenantScope,
        sessionId: string,
        callId: string
      ) => Promise<number | { sourceInputSeq: number; answeringInputSeq?: number } | null>)
    | undefined;

  constructor(options: {
    store: SessionStore;
    surfaces: GenuiStore;
    handlers?: ReadonlyMap<string, SurfaceActionHandler>;
    now?: () => Date;
    provenance?: (
      scope: SessionTenantScope,
      sessionId: string,
      callId: string
    ) => Promise<number | { sourceInputSeq: number; answeringInputSeq?: number } | null>;
  }) {
    this.store = options.store;
    this.surfaces = options.surfaces;
    this.handlers = options.handlers ?? new Map();
    this.now = options.now ?? (() => new Date());
    this.provenance = options.provenance;
  }

  async publish(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    input: {
      surfaceId?: string;
      rendererKey: string;
      components: SessionSurface['components'];
      sourceCallId?: string;
      actions?: readonly SurfaceActionAdmission[];
    }
  ): Promise<PublishResult> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) {
      return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
    }
    if (session.lifecycle !== 'open' || (input.sourceCallId && session.dispatchPaused))
      return {
        outcome: 'refused',
        code: 'permission_denied',
        message: '会话当前不能发布新的执行界面。'
      };
    const memberships = await this.store.listMemberships(scope, sessionId);
    const represented = (actor.authorityCeiling as { onBehalfOf?: { userId?: string } } | undefined)
      ?.onBehalfOf?.userId;
    const principalType = represented ? 'human' : actor.type;
    const principalId = represented ?? actor.id;
    const role = effectiveRole(memberships, principalType, principalId);
    const position = readingPositionOf(session, memberships, principalType, principalId);
    if (!role || !position) {
      return { outcome: 'refused', code: 'permission_denied', message: '无权访问该会话。' };
    }
    if (role && !roleAllows(role, 'surface.act')) {
      return { outcome: 'refused', code: 'permission_denied', message: '无界面发布权限。' };
    }
    const provenance = input.sourceCallId
      ? await this.provenance?.(scope, sessionId, input.sourceCallId)
      : Math.max(1, session.nextInputSeq - 1, position.historyFromInputSeq);
    const sourceInputSeq = typeof provenance === 'number' ? provenance : provenance?.sourceInputSeq;
    const answeringInputSeq =
      typeof provenance === 'object'
        ? provenance?.answeringInputSeq
        : input.sourceCallId
          ? undefined
          : Math.max(1, session.nextInputSeq - 1);
    if (
      sourceInputSeq === null ||
      sourceInputSeq === undefined ||
      !contentVisible(position, 'members', sourceInputSeq)
    )
      return {
        outcome: 'refused',
        code: 'permission_denied',
        message: '无法确认界面的数据来源权限。'
      };
    if ((input.actions ?? []).some((action) => !this.handlers.has(action.actionKey)))
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: '该界面动作尚未接入执行服务。'
      };
    const now = this.now();
    try {
      const admittedActions = new Set((input.actions ?? []).map((action) => action.actionKey));
      for (const component of input.components) {
        if (component.component !== 'a2ui') continue;
        const { eventNames } = validateA2uiJsonl(component.jsonl);
        if (eventNames.some((name) => !admittedActions.has(name)))
          return {
            outcome: 'refused',
            code: 'invalid_request',
            message: '界面中的按钮没有对应的可执行操作。'
          };
      }
    } catch (error) {
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: `${error instanceof Error ? error.message.slice(0, 800) : 'Invalid A2UI stream.'} A2UI v0.9 uses a flat components array: Column/Row children are ID strings. TextField requires label and value; initialize data with updateDataModel. Button uses child referencing a Text component, not label.`
      };
    }
    const surfaceId =
      input.surfaceId ??
      (input.sourceCallId
        ? await this.surfaces.surfaceIdFor(scope, sessionId, input.sourceCallId)
        : newEntityId());
    const existing = await this.surfaces.getSurface(scope, surfaceId);
    // Historical prompts stay readable/replayable, but all new questions are
    // owned by SessionDelegation. A raw surface cannot recreate the old path.
    if (!existing && historicalPromptRenderers.has(input.rendererKey))
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: '请通过共享 Session 问题接口发起提问。'
      };
    if (
      existing &&
      (existing.sessionId !== sessionId ||
        existing.rendererKey !== input.rendererKey ||
        canonicalActionParams(existing.components) !== canonicalActionParams(input.components) ||
        canonicalActionParams(
          existing.actions.map((action) => ({ actionKey: action.actionKey, label: action.label }))
        ) !==
          canonicalActionParams(
            (input.actions ?? []).map((action) => ({
              actionKey: action.actionKey,
              label: action.label
            }))
          ))
    )
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: '界面创建凭据已用于其他内容。'
      };
    const actions: SessionSurface['actions'] =
      existing?.actions ??
      (input.actions ?? []).map((admission) => ({
        actionKey: admission.actionKey,
        label: admission.label,
        actionToken: newToken(),
        expiresAt: new Date(now.getTime() + admission.ttlMs).toISOString()
      }));
    const candidate: SessionSurface = {
      surfaceId,
      sessionId,
      schemaVersion: 1,
      rendererKey: input.rendererKey,
      dataRevision: 0,
      components: input.components,
      sourceInputSeq,
      ...(answeringInputSeq !== undefined ? { answeringInputSeq } : {}),
      audience: 'members',
      ...(input.sourceCallId !== undefined ? { sourceCallId: input.sourceCallId } : {}),
      actions
    };
    // The whitelist IS the validation: anything the schema rejects is
    // refused before any row exists — a blank screen can never publish.
    if (!sessionSurfaceSchema.safeParse(candidate).success) {
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: '界面组件不在白名单 schema 内。'
      };
    }
    const surface =
      existing ??
      (await this.surfaces.insertSurface({
        surfaceId,
        tenantId: scope.tenantId,
        sessionId,
        schemaVersion: candidate.schemaVersion,
        rendererKey: candidate.rendererKey,
        dataRevision: 0,
        components: input.components,
        sourceInputSeq,
        ...(answeringInputSeq !== undefined ? { answeringInputSeq } : {}),
        audience: 'members',
        ...(input.sourceCallId !== undefined ? { sourceCallId: input.sourceCallId } : {}),
        actions,
        now
      }));
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `surface:${surfaceId}:published`,
        type: 'surface.published',
        itemId: `surface:${surfaceId}`,
        source: { kind: 'session', id: sessionId, eventId: `surface:${surfaceId}:published` },
        actor: { type: actor.type, id: actor.id },
        payload: {
          surfaceId,
          sourceInputSeq,
          ...(answeringInputSeq !== undefined ? { answeringInputSeq } : {}),
          rendererKey: input.rendererKey,
          componentCount: input.components.length,
          admittedActions: actions.map((a) => a.actionKey)
        },
        occurredAt: now
      }
    ]);
    return { outcome: 'published', surface };
  }

  async get(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    surfaceId: string
  ): Promise<SessionSurface | null> {
    const surface = await this.surfaces.getSurface(scope, surfaceId);
    if (!surface) return null;
    const memberships = await this.store.listMemberships(scope, surface.sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'session.read')) return null;
    const session = await this.store.getSession(scope, surface.sessionId);
    const position = session ? readingPositionOf(session, memberships, actor.type, actor.id) : null;
    if (
      !position ||
      !contentVisible(position, surface.audience ?? 'members', surface.sourceInputSeq ?? null)
    )
      return null;
    return {
      ...surface,
      actions: await Promise.all(
        surface.actions.map(async (action) => {
          const result = await this.surfaces.getExecution(scope, action.actionToken);
          const intent = result
            ? null
            : await this.surfaces.getActionIntent(scope, action.actionToken);
          return {
            ...action,
            state:
              result?.outcome === 'accepted'
                ? ('accepted' as const)
                : result
                  ? ('rejected' as const)
                  : intent
                    ? ('pending' as const)
                    : ('ready' as const),
            ...(result?.inputRef ? { inputRef: result.inputRef } : {})
          };
        })
      )
    };
  }

  /**
   * Execute one admitted action. The token is the grant: expired or unknown
   * tokens reject; a consumed token replays its recorded outcome
   * (idempotent); a revision mismatch conflicts while KEEPING the draft;
   * success bumps the revision exactly once.
   */
  async act(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    surfaceId: string,
    request: SurfaceActionRequest
  ): Promise<SurfaceActionResult> {
    if (!surfaceActionRequestSchema.safeParse(request).success) {
      return { outcome: 'rejected' };
    }
    const surface = await this.get(scope, actor, surfaceId);
    if (!surface) return { outcome: 'rejected' };
    // The token IS the act grant (contract §8.2): the role ACL gates reading
    // (session.read, via get()) and PUBLISHING mints tokens (surface.act) —
    // a server-admitted short-lived token in a member's hand fires the
    // action, which is the whole point of viewer-facing GenUI (votes/polls).
    const admitted = surface.actions.find((a) => a.actionToken === request.actionToken);
    if (!admitted || admitted.actionKey !== request.actionKey) return { outcome: 'rejected' };
    const intent = await this.surfaces.getActionIntent(scope, request.actionToken);
    if (
      intent &&
      (intent.surfaceId !== surfaceId ||
        intent.actionKey !== request.actionKey ||
        canonicalActionParams(intent.draftParams) !==
          canonicalActionParams({ actor, params: request.params }))
    )
      return { outcome: 'rejected' };
    // Idempotency first: a replayed token returns its recorded result and
    // never executes the handler twice.
    const executed = await this.surfaces.getExecution(scope, request.actionToken);
    if (executed) {
      if (intent) await this.publishActionOutcome(intent, executed);
      return {
        outcome: executed.outcome === 'accepted' ? 'duplicate' : executed.outcome,
        ...(executed.inputRef !== undefined ? { inputRef: executed.inputRef } : {})
      };
    }
    // Existing intents may be checked for a recorded response.
    if (!intent && historicalPromptRenderers.has(surface.rendererKey))
      return { outcome: 'rejected' };
    // Expiry closes NEW authorization, not confirmation of an accepted intent.
    if (!intent && new Date(admitted.expiresAt).getTime() <= this.now().getTime())
      return { outcome: 'rejected' };
    const handler = this.handlers.get(request.actionKey);
    if (!handler) return { outcome: 'rejected' };
    if (!intent && Object.keys(surfaceFormErrors(surface.components, request.params)).length)
      return { outcome: 'rejected' };
    const claimed = await this.surfaces.claimAction({
      tenantId: scope.tenantId,
      sessionId: surface.sessionId,
      surfaceId,
      actionToken: request.actionToken,
      actionKey: request.actionKey,
      baseDataRevision: request.baseDataRevision,
      draftParams: { actor, params: request.params },
      now: this.now()
    });
    if (claimed !== 'claimed') return { outcome: claimed, dataRevision: surface.dataRevision };
    return this.executeIntent(
      {
        tenantId: scope.tenantId,
        sessionId: surface.sessionId,
        surfaceId,
        actionKey: request.actionKey,
        actionToken: request.actionToken,
        draftParams: { actor, params: request.params },
        baseDataRevision: request.baseDataRevision,
        now: this.now()
      },
      handler
    );
  }

  /** Replay only registered, idempotent owners; an exception leaves pending evidence. */
  async recoverPending(
    limit = 50
  ): Promise<
    Array<{ actionToken: string; outcome: 'accepted' | 'rejected' | 'pending'; error?: string }>
  > {
    const results: Array<{
      actionToken: string;
      outcome: 'accepted' | 'rejected' | 'pending';
      error?: string;
    }> = [];
    for (const intent of await this.surfaces.claimPendingActions(this.now(), limit)) {
      try {
        const handler = this.handlers.get(intent.actionKey);
        const input = actionInput(intent);
        if (!handler || !input) {
          results.push({ actionToken: intent.actionToken, outcome: 'pending' });
          continue;
        }
        const recorded = await this.surfaces.getExecution(
          { tenantId: intent.tenantId },
          intent.actionToken
        );
        if (recorded) {
          await this.publishActionOutcome(intent, recorded);
          results.push({
            actionToken: intent.actionToken,
            outcome: recorded.outcome === 'accepted' ? 'accepted' : 'rejected'
          });
          continue;
        }
        const confirmed = await handler.reconcile?.(input);
        if (confirmed) {
          await this.settleIntent(intent, confirmed.inputRef);
          results.push({ actionToken: intent.actionToken, outcome: 'accepted' });
          continue;
        }
        if (!handler.replaySafe) {
          results.push({ actionToken: intent.actionToken, outcome: 'pending' });
          continue;
        }
        const surface = await this.get(
          { tenantId: intent.tenantId },
          input.actor,
          intent.surfaceId
        );
        const role = surface
          ? effectiveRole(
              await this.store.listMemberships({ tenantId: intent.tenantId }, intent.sessionId),
              input.actor.type,
              input.actor.id
            )
          : null;
        if (!role || !roleAllows(role, 'session.read')) {
          // A revoked grant does not prove that a previous effect never happened.
          results.push({ actionToken: intent.actionToken, outcome: 'pending' });
          continue;
        }
        const result = await this.executeIntent(intent, handler);
        results.push({
          actionToken: intent.actionToken,
          outcome: result.outcome === 'accepted' ? 'accepted' : 'rejected'
        });
      } catch (error) {
        results.push({
          actionToken: intent.actionToken,
          outcome: 'pending',
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return results;
  }

  private async executeIntent(
    intent: SurfaceActionClaim,
    handler: SurfaceActionHandler
  ): Promise<SurfaceActionResult> {
    const input = actionInput(intent);
    if (!input) return { outcome: 'rejected' };
    const confirmed = await handler.reconcile?.(input);
    if (confirmed) return this.settleIntent(intent, confirmed.inputRef);
    const surface = await this.surfaces.getSurface({ tenantId: intent.tenantId }, intent.surfaceId);
    const action = surface?.actions.find(
      (candidate) => candidate.actionToken === intent.actionToken
    );
    if (
      !surface ||
      historicalPromptRenderers.has(surface.rendererKey) ||
      !action ||
      new Date(action.expiresAt) <= this.now()
    ) {
      // Keep unresolved effects pending unless their owner can safely rule out a replay.
      if (!handler.replaySafe) throw new Error('expired_action_outcome_unknown');
      await this.surfaces.recordExecution({ ...intent, outcome: 'rejected', now: this.now() });
      await this.publishActionOutcome(intent, { outcome: 'rejected' });
      return { outcome: 'rejected' };
    }
    const result = await handler(input);
    if ('error' in result) {
      await this.surfaces.recordExecution({ ...intent, outcome: 'rejected', now: this.now() });
      await this.publishActionOutcome(intent, { outcome: 'rejected' });
      return { outcome: 'rejected' };
    }
    return this.settleIntent(intent, result.inputRef);
  }

  private async settleIntent(
    intent: SurfaceActionClaim,
    inputRef: string
  ): Promise<SurfaceActionResult> {
    const scope = { tenantId: intent.tenantId };
    const input = actionInput(intent);
    if (!input) return { outcome: 'rejected' };
    const bumped = await this.surfaces.getSurface(scope, intent.surfaceId);
    await this.surfaces.recordExecution({
      ...intent,
      outcome: 'accepted',
      inputRef,
      now: this.now()
    });
    const recorded = await this.surfaces.getExecution(scope, intent.actionToken);
    if (!recorded || recorded.outcome !== 'accepted' || recorded.inputRef !== inputRef)
      return { outcome: 'rejected' };
    await this.publishActionOutcome(intent, recorded);
    return {
      outcome: 'accepted',
      inputRef,
      dataRevision: bumped?.dataRevision ?? intent.baseDataRevision + 1
    };
  }

  private async publishActionOutcome(
    intent: SurfaceActionClaim,
    result: { outcome: SurfaceActionResult['outcome']; inputRef?: string }
  ): Promise<void> {
    const scope = { tenantId: intent.tenantId };
    const input = actionInput(intent);
    if (!input) return;
    const surface = await this.surfaces.getSurface(scope, intent.surfaceId);
    await this.store.appendEvents(scope, intent.sessionId, [
      {
        eventId: `surface:${intent.surfaceId}:action:${intent.actionToken}`,
        type: 'surface.action',
        itemId: `surface:${intent.surfaceId}`,
        source: {
          kind: 'session',
          id: intent.sessionId,
          eventId: `surface:${intent.surfaceId}:action:${intent.actionToken}`
        },
        actor: { type: input.actor.type, id: input.actor.id },
        payload: {
          surfaceId: intent.surfaceId,
          actionKey: intent.actionKey,
          inputRef: result.inputRef,
          status: result.outcome,
          sourceInputSeq: surface?.sourceInputSeq,
          answeringInputSeq: surface?.answeringInputSeq,
          dataRevision: surface?.dataRevision ?? intent.baseDataRevision + 1
        },
        occurredAt: this.now()
      }
    ]);
    await this.surfaces.markActionProjected(scope, intent.actionToken, this.now());
  }
}

function actionInput(intent: SurfaceActionClaim): SurfaceActionHandlerInput | null {
  const { actor, params } = intent.draftParams as {
    actor?: SessionActorRef;
    params?: Record<string, unknown>;
  };
  if (
    !actor ||
    !['human', 'agent', 'service'].includes(actor.type) ||
    typeof actor.id !== 'string' ||
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params)
  )
    return null;
  return {
    idempotencyKey: `surface-action:${intent.actionToken}`,
    tenantId: intent.tenantId,
    sessionId: intent.sessionId,
    surfaceId: intent.surfaceId,
    actionKey: intent.actionKey,
    params,
    actor
  };
}

export { canonicalJson as canonicalActionParams } from '@keeco/session';

function newToken(): string {
  return randomBytes(32).toString('base64url');
}
