import { collaborationTitleFromMessage } from './channel-conversations.js';
import type { A2ASessionProjection } from '@keeco/protocol-a2a';
import {
  SessionRunProjection,
  type SessionAdmissionStore,
  type SessionStore
} from '@keeco/session/portable';

/**
 * Ordinary A2A peer tasks enter their conversation as child runs. An explicit
 * human card submission opens its own Session, with the accepted run as its
 * mainline. Both paths preserve the authenticated owner and pinned agent.
 *
 * The protocol adapter keeps its own admission (inbound intent idempotency +
 * task binding over the run ledger); this projection carries product
 * identity only. Failure discipline (same as `AgentRuntimeTrigger.record`):
 * a projection failure throws AFTER the durable accept, so the JSON-RPC call
 * fails honestly and the peer's retry replays the intent — re-projection is
 * idempotent (ensureSessionByAlias converges, re-bind to the same session is
 * a no-op UPDATE, membership and events are conflict-no-op / source-id
 * idempotent).
 */

/**
 * The A2A conversation's alias source key: agent endpoint + peer + context.
 * The intent's contextId is peer-chosen when supplied, so it is qualified by
 * the endpoint and peer composite — the namespace stays independent of every
 * other entry's keys and two peers can never collide on a
 * contextId of their own choosing.
 */
export function a2aConversationSourceId(
  agentKey: string,
  peerKey: string,
  contextId: string
): string {
  return `a2a:${agentKey}:${peerKey}:${contextId}`;
}

export class SessionA2AProjection implements A2ASessionProjection {
  private readonly store: SessionStore;
  private readonly runs: SessionRunProjection;
  private readonly now: () => Date;

  constructor(options: {
    store: SessionStore;
    admission: SessionAdmissionStore;
    now?: () => Date;
  }) {
    this.store = options.store;
    this.runs = new SessionRunProjection({ store: options.store, admission: options.admission });
    this.now = options.now ?? (() => new Date());
  }

  async projectPeerTask(input: {
    readonly cardConversation?: boolean;
    readonly run: { readonly id: string; readonly tenantId: string; readonly workspaceId: string };
    readonly agentKey: string;
    readonly agent: { readonly agentId: string; readonly installationId: string } | null;
    readonly peerKey: string;
    readonly contextId: string;
    readonly ownerSubject: { readonly kind: 'user' | 'service'; readonly id: string };
    readonly prompt: string;
  }): Promise<string | void> {
    const scope = { tenantId: input.run.tenantId };
    // One neutral Session per A2A conversation, owned by the authenticated
    // boundary principal (the protocol lane is the projecting actor, never
    // the owner).
    const { session } = await this.store.ensureSessionByAlias({
      tenantId: input.run.tenantId,
      workspaceId: input.run.workspaceId,
      sourceKind: 'a2a',
      sourceId: input.cardConversation
        ? `card:${input.run.id}`
        : a2aConversationSourceId(input.agentKey, input.peerKey, input.contextId),
      ownerType: input.ownerSubject.kind === 'user' ? 'human' : 'service',
      ownerId: input.ownerSubject.id,
      title: collaborationTitleFromMessage(input.prompt),
      now: this.now()
    });
    // Participant fact: the pinned executing agent joins the roster at the
    // smallest scope (no history grant, boundary at "now"). Free agents carry
    // no principal identity — their provenance stays in the run facts below.
    if (input.agent) {
      await this.store.addMembership({
        sessionId: session.id,
        tenantId: input.run.tenantId,
        principalType: 'agent',
        principalId: input.agent.agentId,
        role: 'editor',
        historyGrant: false,
        historyFromInputSeq: session.nextInputSeq,
        now: this.now()
      });
    }
    const runRole = input.cardConversation ? 'root' : 'child';
    const binding = await this.store.bindRun(
      scope,
      {
        sessionId: session.id,
        runId: input.run.id,
        runRole,
        parentRunId: null,
        sealedStrategy: 'agent',
        stopEpoch: session.stopEpoch
      },
      this.now()
    );
    if (input.cardConversation) {
      if (binding.outcome !== 'bound')
        throw new Error('Card run could not be bound to its Session.');
      if (!session.mainRunId) await this.store.setMainRun(scope, session.id, input.run.id);
      const eventId = `a2a:${input.run.id}:input`;
      await this.store.appendEvents(scope, session.id, [
        {
          eventId,
          type: 'history.user_message',
          source: { kind: 'run', id: input.run.id, eventId },
          actor: { type: 'human', id: input.ownerSubject.id },
          itemId: eventId,
          payload: { text: input.prompt, historical: true },
          occurredAt: this.now()
        }
      ]);
    }
    // Non-item activity fact; idempotent by source event id.
    await this.runs.projectRunStarted(
      scope,
      session.id,
      { runId: input.run.id, runRole },
      this.now()
    );
    if (input.cardConversation) return session.id;
  }
}
