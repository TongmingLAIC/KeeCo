import {
  SessionError,
  SessionItemProjection,
  readingPositionOf,
  type SessionContextService,
  type SessionAdmissionStore
} from '@keeco/session';
import type { createSessionAutoCompaction } from '@keeco/execution-plane';
import type {
  SessionApplicationGuard,
  SessionApplicationPermission
} from './session-application-policy.js';

export interface RequestedCompactionInput {
  tenantId: string;
  userId: string;
  sessionId: string;
  modelId: string;
  signal: AbortSignal;
}

export type RequestedCompactionResult =
  { status: 'compacted'; throughSeq: number } | { status: 'unchanged' };

/** Idle-session maintenance over the same governed summarizer and context owner. */
export function createRequestedSessionCompaction(options: {
  store: ConstructorParameters<typeof SessionContextService>[0]['store'];
  admission: SessionAdmissionStore;
  context: SessionContextService;
  workspaceId: string;
  compact: ReturnType<typeof createSessionAutoCompaction>;
  application?: SessionApplicationGuard;
}) {
  const active = new Set<string>();
  return async (input: RequestedCompactionInput): Promise<RequestedCompactionResult> => {
    const scope = { tenantId: input.tenantId };
    const withApplication = <T>(
      required: readonly SessionApplicationPermission[],
      task: () => Promise<T>
    ) =>
      options.application ? options.application.withPermissions(input, required, task) : task();
    const key = `${input.tenantId}:${input.sessionId}`;
    if (active.has(key)) throw new SessionError('invalid_request', '当前会话正在压缩，请稍候。');
    active.add(key);
    try {
      const check = async () => {
        await withApplication(['sessions.read', 'sessions.send'], async () => undefined);
        input.signal.throwIfAborted();
        const session = await options.store.getSession(scope, input.sessionId);
        const members = await options.store.listMemberships(scope, input.sessionId);
        const position = session && readingPositionOf(session, members, 'human', input.userId);
        if (
          !session ||
          session.workspaceId !== options.workspaceId ||
          session.lifecycle !== 'open' ||
          position?.audience !== 'owner' ||
          position.historyFromInputSeq > 1
        )
          throw new SessionError(
            'permission_denied',
            '只有拥有完整历史访问权限的会话所有者可以压缩上下文。'
          );
        const busy = () =>
          new SessionError('invalid_request', '请等待当前任务和排队任务结束后再压缩。');
        if (await options.admission.liveRootRun(scope, input.sessionId)) throw busy();
        // A context-only input is attached immediately and intentionally stays
        // attached until adopted. It does not schedule work or race compaction.
        let afterSeq = 0;
        for (;;) {
          const page = await options.admission.listInputs(scope, input.sessionId, {
            afterSeq,
            pendingOnly: true,
            limit: 100,
            withAuthorityCeiling: false
          });
          if (page.some((row) => row.kind !== 'context' || row.status !== 'attached')) throw busy();
          if (page.length < 100) break;
          afterSeq = page[page.length - 1]!.inputSeq;
        }
        input.signal.throwIfAborted();
        return { session, position };
      };
      const baseline = await check();
      const head = await options.store.eventHead(scope, input.sessionId);
      await new SessionItemProjection({ store: options.store }).advance(scope, input.sessionId);
      const snapshot = await withApplication(['sessions.read'], () =>
        options.context.buildSnapshot(scope, input.sessionId, {
          position: baseline.position,
          beforeInputSeq: baseline.session.nextInputSeq
        })
      );
      const validateControl = async () => {
        const current = await check();
        const changed = () =>
          new SessionError('invalid_request', '压缩期间会话已变化，本次摘要未写入，请重试。');
        const matches = (session: typeof baseline.session) =>
          session.id === baseline.session.id &&
          session.tenantId === baseline.session.tenantId &&
          session.workspaceId === baseline.session.workspaceId &&
          session.lifecycle === baseline.session.lifecycle &&
          session.controlRevision === baseline.session.controlRevision &&
          session.policyRevision === baseline.session.policyRevision &&
          session.stopEpoch === baseline.session.stopEpoch &&
          session.nextInputSeq === baseline.session.nextInputSeq;
        if (!matches(current.session)) throw changed();
        let checkedThrough = head;
        for (;;) {
          input.signal.throwIfAborted();
          const final = await options.store.getSession(scope, input.sessionId);
          if (!final || !matches(final)) throw changed();
          const currentHead = Math.max(0, final.nextEventSeq - 1);
          if (currentHead === checkedThrough) break;
          const page = await options.store.listEvents(scope, input.sessionId, {
            afterSeq: checkedThrough
          });
          // The compactor publishes timeline progress while its source is held.
          if (
            page.lastSeq <= checkedThrough ||
            page.events.some(
              (event) => event.type !== 'context.compaction' || event.actor.type !== 'service'
            )
          )
            throw changed();
          checkedThrough = page.lastSeq;
        }
        input.signal.throwIfAborted();
      };
      const validate = async () => {
        await validateControl();
        const current = await withApplication(['sessions.read'], () =>
          options.context.buildSnapshot(scope, input.sessionId, {
            position: baseline.position,
            beforeInputSeq: baseline.session.nextInputSeq
          })
        );
        if (current.digest !== snapshot.digest)
          throw new SessionError('invalid_request', '压缩期间历史已变化，本次摘要未写入，请重试。');
        // Source reads and the last application-policy await can race stop,
        // membership, cancellation, or a newly accepted input. Recheck the
        // original Session boundary after those awaits before disclosure.
        await validateControl();
      };
      const result = await options.compact({
        trigger: 'manual',
        snapshot,
        sessionId: input.sessionId,
        prompt: '',
        principal: {
          tenantId: input.tenantId,
          workspaceId: options.workspaceId,
          subject: { kind: 'user', id: input.userId },
          source: 'http-session',
          delegatedBy: null
        },
        model: {
          identifier: input.modelId,
          ...(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.modelId)
            ? { modelCatalogId: input.modelId }
            : {})
        },
        signal: input.signal,
        validateControl,
        validate,
        persist: async (summary) => {
          await validate();
          await withApplication(['sessions.read', 'sessions.send'], () =>
            options.context.compactAutomatically(scope, input.sessionId, {
              ...summary,
              sourceDigest: snapshot.digest,
              beforeInputSeq: baseline.session.nextInputSeq,
              audience: 'owner',
              trigger: 'manual',
              actor: { type: 'human', id: input.userId },
              now: new Date()
            })
          );
        }
      });
      if (result && 'pending' in result)
        throw new SessionError('invalid_request', '当前会话正在压缩，请稍候。');
      return result
        ? { status: 'compacted', throughSeq: result.throughSeq }
        : { status: 'unchanged' };
    } finally {
      active.delete(key);
    }
  };
}
