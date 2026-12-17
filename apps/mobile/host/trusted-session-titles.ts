import {
  isConnectedModel,
  SessionTitleGeneration,
  sessionTitleSourceSnapshot,
  sessionTitleSourceSnapshotStatements,
  type LocalConnectedSpeechModels,
  type SessionTitleDispatchInput
} from '@keeco/execution-plane/portable';
import {
  createAdHocModelCall,
  PersonalLocalModelAccessPolicy
} from '@keeco/model-gateway/portable';
import { SessionTitles, type SessionManagementContext } from '@keeco/session/portable';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedSessionStores } from './trusted-session-entries.js';

export function createTrustedSessionTitles(
  driver: MobileSqliteDriver,
  stores: TrustedSessionStores,
  connected: LocalConnectedSpeechModels | null,
  now: () => number,
  sessionContext: () => Promise<SessionManagementContext>,
  withSessions: <T>(task: () => Promise<T>) => Promise<T>
) {
  const call = createAdHocModelCall({
    store: stores.catalog,
    credentials: stores.credentials,
    policy: new PersonalLocalModelAccessPolicy(stores.catalog, async (principal) => [principal])
  });

  // The send's plugin and permission scopes expire before either background effect.
  const withSource = async <T>(
    input: SessionTitleDispatchInput,
    task: (ctx: SessionManagementContext) => Promise<T>
  ): Promise<T> => {
    const ctx = await sessionContext();
    if (ctx.tenantId !== input.tenantId || ctx.actor.id !== input.userId)
      throw new Error('session_title_actor_unavailable');
    const source = await sessionTitleSourceSnapshot(ctx.store, input, ctx.workspaceId);
    if (source?.lifecycle !== 'open') throw new Error('session_title_dispatch_denied');
    return driver.withCommitGuard(sessionTitleSourceSnapshotStatements(source), () =>
      withSessions(() => ctx.withPermission('sessions.read', () => task(ctx)))
    );
  };

  let foreground: AbortController | undefined;
  let suspended = false;
  const generation = new SessionTitleGeneration({
    store: stores.sessions,
    admission: stores.admission,
    titles: new SessionTitles({ store: stores.sessions, now: () => new Date(now()) }),
    async complete(input) {
      if (suspended) return null;
      const { tenantId, userId, modelIdentifier, instruction, prompt } = input;
      foreground ??= new AbortController();
      const signal = AbortSignal.any([input.signal, foreground.signal]);
      const beforeDispatch = () => withSource(input, async () => undefined);
      await beforeDispatch();
      signal.throwIfAborted();
      if (isConnectedModel(modelIdentifier))
        return (
          connected?.completeText({ tenantId, userId }, modelIdentifier, {
            instruction,
            prompt,
            signal,
            beforeDispatch
          }) ?? null
        );
      const response = await call({
        tenantId,
        userId,
        modelIdentifier,
        generate: {
          diagnosticPurpose: 'session-title',
          diagnosticSessionId: input.sourceSessionId,
          transcript: [{ role: 'user', content: prompt }],
          instructions: [instruction],
          tools: [],
          stream: false,
          signal,
          beforeDispatch
        }
      });
      return response.content ?? null;
    },
    async publication({ scope, sessionId, principalUserId, sourceEvidence, commit }) {
      if (suspended) return null;
      return withSource(
        {
          tenantId: scope.tenantId,
          userId: principalUserId,
          sourceSessionId: sessionId,
          sourceEvidence
        },
        (ctx) => ctx.withPermission('sessions.manage', commit)
      );
    }
  });

  return {
    get active() {
      return suspended ? undefined : generation;
    },
    suspend() {
      // Keep the input deduplication state: cancelling a request does not undo provider billing.
      suspended = true;
      foreground?.abort();
      foreground = undefined;
      return generation.waitForPending();
    },
    resume() {
      suspended = false;
    },
    close: () => generation.close()
  };
}
