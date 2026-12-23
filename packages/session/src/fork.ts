import { newEntityId } from '@keeco/ids';
import type { SessionActorRef } from './admission.js';
import { SessionError, effectiveRole, roleAllows, type SessionRecord } from './domain.js';
import {
  readingPositionOf,
  contentVisible,
  contentSourceInputSeq,
  type ReadingPosition
} from './policy.js';
import type { SessionStore, SessionTenantScope } from './ports.js';

/**
 * US08 session fork: a NEW identity with an EXPLICIT boundary and minimal
 * context (contract §6/§8): the fork records where it split (throughSeq) and
 * may carry one caller-supplied context reference — nothing else. Queued
 * inputs, approvals, leases, goals/auto-continuation and delegations are
 * NEVER copied: the fork owns no in-flight work it did not start itself.
 *
 * The boundary facts land on BOTH sides — the source learns it was forked,
 * the fork names its source — so lineage is reconstructable from the event
 * logs alone. The fork's history starts empty: the inviter who wants shared
 * history grants it explicitly through the normal membership surface.
 */

export interface SessionForkOptions {
  store: SessionStore;
  contextReader?: (
    scope: SessionTenantScope,
    sessionId: string,
    reference: string,
    throughSeq: number,
    position: ReadingPosition
  ) => Promise<NonNullable<SessionRecord['forkOrigin']>['context'] | null>;
  /** Boundary and inherited conversation for a fork that starts at one turn. */
  turnContext?: (
    scope: SessionTenantScope,
    sessionId: string,
    position: ReadingPosition,
    at: ForkTurn
  ) => Promise<{
    throughSeq: number;
    context: NonNullable<SessionRecord['forkOrigin']>['context'];
  } | null>;
  now?: () => Date;
}

/** Start a fork after a turn's reply, or before its input so the message can be rewritten. */
export interface ForkTurn {
  inputSeq: number;
  placement: 'after' | 'before';
}

export type ForkResult =
  | { outcome: 'forked'; fork: SessionRecord; boundary: { throughSeq: number } }
  | { outcome: 'replay'; fork: SessionRecord; boundary: { throughSeq: number } }
  | {
      outcome: 'refused';
      code: 'session_not_found' | 'permission_denied' | 'invalid_request';
      message: string;
    };

export class SessionFork {
  private readonly store: SessionStore;
  private readonly now: () => Date;
  private readonly contextReader: SessionForkOptions['contextReader'];
  private readonly turnContext: SessionForkOptions['turnContext'];

  constructor(options: SessionForkOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.contextReader = options.contextReader;
    this.turnContext = options.turnContext;
  }

  async snapshots(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string
  ): Promise<Array<{ reference: string; throughSeq: number; sectionCount: number }> | null> {
    const session = await this.store.getSession(scope, sessionId);
    const position = session
      ? readingPositionOf(
          session,
          await this.store.listMemberships(scope, sessionId),
          actor.type,
          actor.id
        )
      : null;
    if (!position) return null;
    const snapshots: Array<{ reference: string; throughSeq: number; sectionCount: number }> = [];
    let afterSeq = -1;
    for (;;) {
      const page = await this.store.listEvents(scope, sessionId, { afterSeq, limit: 500 });
      for (const event of page.events) {
        const payload = event.payload as { digest?: unknown; sectionCount?: unknown };
        if (
          event.type === 'context.snapshot' &&
          typeof payload.digest === 'string' &&
          contentVisible(
            position,
            event.audience ?? 'members',
            contentSourceInputSeq(event.payload)
          )
        )
          snapshots.push({
            reference: payload.digest,
            throughSeq: event.seq,
            sectionCount: Number(payload.sectionCount) || 0
          });
      }
      if (page.events.length < 500) break;
      afterSeq = page.lastSeq;
    }
    return snapshots.slice(-50).reverse();
  }

  /**
   * Fork a session at an explicit boundary. `contextRef` is the ONLY content
   * that may cross the boundary — a digest of an already-authorized snapshot
   * the forker could read; it is recorded as a fact the fork owns, never as
   * copied rows.
   */
  async fork(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    input: {
      /** Pre-allocated fork identity for crash-safe replay. */
      forkSessionId?: string;
      title?: string;
      /** Split point in the source's event log; default = current head. */
      throughSeq?: number;
      /** Explicit minimal context: a snapshot digest reference (optional). */
      contextRef?: string;
      /** Start at one turn; the server derives the boundary and the inherited conversation. */
      fromTurn?: ForkTurn;
      creationToken?: string;
    }
  ): Promise<ForkResult> {
    if (
      input.fromTurn &&
      (input.throughSeq !== undefined ||
        input.contextRef !== undefined ||
        !Number.isSafeInteger(input.fromTurn.inputSeq) ||
        input.fromTurn.inputSeq < 1)
    ) {
      return { outcome: 'refused', code: 'invalid_request', message: '分支起点不合法。' };
    }
    const contextRef = input.fromTurn
      ? `turn:${input.fromTurn.placement}:${input.fromTurn.inputSeq}`
      : input.contextRef;
    const source = await this.store.getSession(scope, sessionId);
    if (!source || source.lifecycle === 'tombstoned') {
      return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
    }
    const memberships = await this.store.listMemberships(scope, sessionId);
    const position = readingPositionOf(source, memberships, actor.type, actor.id);
    if (!position) {
      return { outcome: 'refused', code: 'permission_denied', message: '无权访问该会话。' };
    }
    if (
      input.throughSeq !== undefined &&
      (!Number.isSafeInteger(input.throughSeq) || input.throughSeq < 0)
    ) {
      return { outcome: 'refused', code: 'invalid_request', message: '边界序号不能为负。' };
    }
    // The server-issued draft already owns a UUIDv7 identity. Reuse it for
    // retries instead of manufacturing a prefixed ID that submission rejects.
    const draftId = input.creationToken
      ? await this.store.getDraftId(scope, actor.id, input.creationToken)
      : null;
    if (
      input.creationToken &&
      (!draftId || (input.forkSessionId && input.forkSessionId !== draftId))
    )
      return { outcome: 'refused', code: 'invalid_request', message: '分支创建凭据已失效。' };
    const forkId = draftId ?? input.forkSessionId ?? newEntityId();
    if (draftId || input.forkSessionId) {
      const existing = await this.store.getSession(scope, forkId);
      if (existing) {
        const origin = existing.forkOrigin;
        if (
          existing.ownerType !== actor.type ||
          existing.ownerId !== actor.id ||
          !origin ||
          origin.sourceSessionId !== sessionId ||
          (input.throughSeq !== undefined && input.throughSeq !== origin.throughSeq) ||
          (input.title !== undefined && input.title !== origin.requestTitle) ||
          (contextRef ?? null) !== origin.contextRef
        )
          return {
            outcome: 'refused',
            code: 'invalid_request',
            message: '分支创建凭据已用于其他内容。'
          };
        return { outcome: 'replay', fork: existing, boundary: { throughSeq: origin.throughSeq } };
      }
    }
    let throughSeq: number;
    let context: NonNullable<SessionRecord['forkOrigin']>['context'] | null | undefined;
    if (input.fromTurn) {
      const turn = await this.turnContext?.(scope, sessionId, position, input.fromTurn);
      if (!turn)
        return {
          outcome: 'refused',
          code: 'invalid_request',
          message: '这条消息不能作为分支起点。'
        };
      throughSeq = turn.throughSeq;
      context = turn.context;
    } else {
      throughSeq = input.throughSeq ?? (await this.store.eventHead(scope, sessionId));
      if (throughSeq > (await this.store.eventHead(scope, sessionId)))
        return { outcome: 'refused', code: 'invalid_request', message: '分支边界尚未存在。' };
      context = input.contextRef
        ? await this.contextReader?.(scope, sessionId, input.contextRef, throughSeq, position)
        : [];
    }
    if (!context)
      return {
        outcome: 'refused',
        code: 'permission_denied',
        message: '上下文快照不存在、超出边界或不在当前授权内。'
      };
    try {
      const result = await this.store.createFork({
        sessionId: forkId,
        tenantId: source.tenantId,
        workspaceId: source.workspaceId,
        ownerType: actor.type,
        ownerId: actor.id,
        title:
          `分支• ${(input.title ?? source.title).replace(/^(?:分支\s*•\s*)+/, '').trim() || '未命名会话'}`.slice(
            0,
            200
          ),
        origin: {
          sourceSessionId: sessionId,
          throughSeq,
          requestTitle: input.title ?? source.title,
          contextRef: contextRef ?? null,
          context
        },
        expectedPolicyRevision: source.policyRevision,
        ...(input.creationToken ? { creationToken: input.creationToken } : {}),
        now: this.now()
      });
      return {
        outcome: result.replayed ? 'replay' : 'forked',
        fork: result.session,
        boundary: { throughSeq }
      };
    } catch (error) {
      if (!(error instanceof SessionError)) throw error;
      return {
        outcome: 'refused',
        code: error.code === 'permission_denied' ? 'permission_denied' : 'invalid_request',
        message: error.message
      };
    }
  }

  /**
   * G3 branch adoption (handoff: 分支采纳成为可恢复内容): record that a fork's
   * content was adopted back into its source session. One durable fact per
   * (source, branch) — idempotent by source event id, so a repeated request
   * converges on the same row instead of minting history. Adoption records
   * the DECISION; the adopted content itself still travels through the real
   * resource/link owners — this never copies branch rows into the source.
   */
  async adopt(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    input: { forkSessionId: string; note?: string }
  ): Promise<
    | { outcome: 'adopted'; forkSessionId: string }
    | {
        outcome: 'refused';
        code:
          | 'session_not_found'
          | 'fork_not_found'
          | 'not_a_fork_of_this_session'
          | 'permission_denied';
        message: string;
      }
  > {
    const source = await this.store.getSession(scope, sessionId);
    if (!source || source.lifecycle === 'tombstoned') {
      return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
    }
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'resource.bind')) {
      return { outcome: 'refused', code: 'permission_denied', message: '无权采纳分支内容。' };
    }
    if (!input.forkSessionId || input.forkSessionId === sessionId) {
      return { outcome: 'refused', code: 'fork_not_found', message: '分支不存在。' };
    }
    const fork = await this.store.getSession(scope, input.forkSessionId);
    const origin = fork?.forkOrigin ?? null;
    if (!fork || !origin) {
      return { outcome: 'refused', code: 'fork_not_found', message: '分支不存在。' };
    }
    if (origin.sourceSessionId !== sessionId || fork.tenantId !== source.tenantId) {
      return {
        outcome: 'refused',
        code: 'not_a_fork_of_this_session',
        message: '该会话不是此来源的分支。'
      };
    }
    const eventId = `branch:${input.forkSessionId}:adopted`;
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId,
        type: 'branch.adopted',
        source: { kind: 'session', id: sessionId, eventId },
        actor: { type: actor.type, id: actor.id },
        itemId: eventId,
        payload: {
          forkSessionId: input.forkSessionId,
          forkTitle: fork.title,
          boundaryThroughSeq: origin.throughSeq,
          adoptedBy: `${actor.type}:${actor.id}`,
          ...(input.note ? { note: input.note } : {}),
          summary: `分支已采纳：${fork.title}`
        },
        occurredAt: this.now()
      }
    ]);
    return { outcome: 'adopted', forkSessionId: input.forkSessionId };
  }

  /**
   * G3 adoption surface: the lineage of this session's branches (forks whose
   * origin names this session), newest first. Lineage only — never branch
   * content: reading a branch's own history stays a membership question in
   * that branch. Null means no session or no reading position (the route
   * maps both to the same 404, no existence oracle).
   */
  async branches(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string
  ): Promise<Array<{
    sessionId: string;
    title: string;
    lifecycle: string;
    throughSeq: number;
    updatedAt: Date;
  }> | null> {
    const session = await this.store.getSession(scope, sessionId);
    const position = session
      ? readingPositionOf(
          session,
          await this.store.listMemberships(scope, sessionId),
          actor.type,
          actor.id
        )
      : null;
    if (!position) return null;
    return this.store.listForks(scope, sessionId);
  }
}
