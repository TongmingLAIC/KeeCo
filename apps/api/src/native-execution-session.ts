import { collaborationTitleFromMessage } from './channel-conversations.js';
import type { NativeExecutionSessionProjection } from './agent-runtime-sessions.js';
import type { SessionAdmissionStore, SessionStore } from '@keeco/session/portable';

/**
 * US11 native-execution entry (migration map §2): every manually triggered
 * Run projects into the unified Session for its runtime conversation — the
 * trigger keeps its own admission (the runtime session IS the admission
 * credential: publication pin, request-key idempotency), and this projection
 * binds the durably submitted Run as the Session's root Run when the
 * mainline slot is free, or as a child of the live root when another
 * execution is already driving the conversation. `agent_executions` and
 * `agent_runtime_sessions` stay pure projections/credentials; the unified
 * Session carries the product identity.
 *
 * Failure discipline (same as `AgentRuntimeTrigger.record`): a projection
 * failure throws AFTER the durable accept, so the route fails honestly and
 * the same requestKey replays into both projections idempotently — bindRun
 * on an already-bound Run is a no-op UPDATE, and ensureSessionByAlias
 * converges on the existing alias row.
 */
export class SessionNativeExecutionProjection implements NativeExecutionSessionProjection {
  private readonly store: SessionStore;
  private readonly admission: SessionAdmissionStore;
  private readonly now: () => Date;

  constructor(options: {
    store: SessionStore;
    admission: SessionAdmissionStore;
    now?: () => Date;
  }) {
    this.store = options.store;
    this.admission = options.admission;
    this.now = options.now ?? (() => new Date());
  }

  async projectTriggeredRun(input: {
    run: { id: string; tenantId: string; workspaceId: string };
    conversationId: string;
    ownerUserId: string;
    prompt: string;
  }): Promise<void> {
    const scope = { tenantId: input.run.tenantId };
    // One neutral Session per runtime conversation, owned by the human who
    // launched it (the trigger lane is the projecting actor, never the owner).
    const { session } = await this.store.ensureSessionByAlias({
      tenantId: input.run.tenantId,
      workspaceId: input.run.workspaceId,
      sourceKind: 'agent-execution',
      sourceId: input.conversationId,
      ownerType: 'human',
      ownerId: input.ownerUserId,
      title: collaborationTitleFromMessage(input.prompt),
      now: this.now()
    });
    // Root when the mainline slot is free (or this run already holds it —
    // replay); child of the live root when another execution drives the
    // conversation. A concurrent trigger can win the unique live-root slot
    // between the read and the bind; the outcome says so and we look again
    // (the winner may also settle in between, freeing the slot).
    let childOf: string | null = null;
    let bound = false;
    for (let attempt = 0; !bound && attempt < 3; attempt += 1) {
      const live = await this.admission.liveRootRun(scope, session.id);
      if (live && live.runId !== input.run.id) {
        childOf = live.runId;
        break;
      }
      const binding = await this.store.bindRun(
        scope,
        {
          sessionId: session.id,
          runId: input.run.id,
          runRole: 'root',
          sealedStrategy: 'agent',
          stopEpoch: session.stopEpoch
        },
        this.now()
      );
      if (binding.outcome === 'bound') {
        await this.store.setMainRun(scope, session.id, input.run.id);
        bound = true;
      }
    }
    if (bound) return;
    if (childOf === null) {
      // Three lost races with the slot freeing and refilling underneath —
      // not a real state, but fail honestly (replayable) instead of leaving
      // the run silently unprojected.
      throw new Error('native execution run could not bind to its session');
    }
    // Parallel child run, never a queue — each trigger is an independent
    // pinned-publication execution.
    await this.store.bindRun(
      scope,
      {
        sessionId: session.id,
        runId: input.run.id,
        runRole: 'child',
        parentRunId: childOf,
        sealedStrategy: 'agent',
        stopEpoch: session.stopEpoch
      },
      this.now()
    );
  }
}
