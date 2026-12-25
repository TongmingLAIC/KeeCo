import type { AcpSessionProjection } from '@keeco/protocol-acp';
import {
  SessionRunProjection,
  type SessionAdmissionStore,
  type SessionStore
} from '@keeco/session/portable';

/**
 * US11 inbound peer-protocol entry (migration map §2, ACP half of the
 * A2A/ACP row): every durably accepted ACP editor turn projects into the
 * unified Session for its ACP conversation — the turn's run binds as a
 * CHILD run (an inbound editor turn never competes for the human
 * mainline's single live-root slot), the conversation converges on one
 * Session keyed by the (agent, admission scope, protocol session)
 * composite, and participants land as facts: the admitted boundary subject
 * owns the Session, the pinned executing agent joins the roster at the
 * smallest scope.
 *
 * The protocol adapter keeps its own turn/run facts (deterministic turn
 * submit keys, restart recovery); this projection carries product identity
 * only. Failure discipline (same as `AgentRuntimeTrigger.record` and the
 * A2A entry): a projection failure throws AFTER the durable turn↔run
 * binding, so the protocol request fails honestly and the retry — or
 * restart recovery, which re-projects every open turn — converges
 * idempotently (ensureSessionByAlias converges, re-bind to the same session
 * is a no-op UPDATE, membership and events are conflict-noop / source-id
 * idempotent).
 */

const TITLE_MAX_RUNES = 60;
const DEFAULT_TITLE = 'New conversation';

/**
 * Same derivation as the legacy `collaborationTitleFromMessage`
 * (apps/api/src/channel-conversations.ts, collaboration_title.go): split on
 * whitespace/control/format characters, cap at 60 runes. Duplicated here
 * because apps cannot import each other's modules; keep the two copies in
 * sync or move both onto a shared package when one more consumer appears.
 */
function titleFromMessage(message: string): string {
  const title = message
    .split(/[\s\p{Cc}\p{Cf}]/u)
    .filter((field) => field !== '')
    .join(' ')
    .trim();
  if (title === '') return DEFAULT_TITLE;
  const runes = [...title];
  if (runes.length > TITLE_MAX_RUNES) return `${runes.slice(0, TITLE_MAX_RUNES - 1).join('')}…`;
  return title;
}

/**
 * The ACP conversation's alias source key: agent + admission scope +
 * protocol session. The scopeKey is the length-prefixed `acpScopeKey`
 * composite (unambiguous — no delimiter injection), and the sessionId is
 * server-minted with collision refusal at session creation; qualifying it
 * by agent and scope keeps this entry's namespace independent of every
 * other entry's keys and lets the same editor run again in a
 * fresh conversation without ever colliding.
 */
export function acpConversationSourceId(
  agentKey: string,
  scopeKey: string,
  sessionId: string
): string {
  return `acp:${agentKey}:${scopeKey}:${sessionId}`;
}

export class SessionAcpProjection implements AcpSessionProjection {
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

  async projectEditorTurn(input: {
    readonly run: { readonly id: string; readonly tenantId: string; readonly workspaceId: string };
    readonly agentKey: string;
    readonly agent: { readonly agentId: string; readonly installationId: string } | null;
    readonly sessionKey: string;
    readonly sessionId: string;
    readonly scopeKey: string;
    readonly ownerSubject: { readonly kind: 'user' | 'service'; readonly id: string };
    readonly prompt: string;
  }): Promise<void> {
    const scope = { tenantId: input.run.tenantId };
    // One neutral Session per ACP conversation, owned by the admitted
    // boundary subject (the protocol lane is the projecting actor, never
    // the owner).
    const { session } = await this.store.ensureSessionByAlias({
      tenantId: input.run.tenantId,
      workspaceId: input.run.workspaceId,
      sourceKind: 'acp',
      sourceId: acpConversationSourceId(input.agentKey, input.scopeKey, input.sessionId),
      ownerType: input.ownerSubject.kind === 'user' ? 'human' : 'service',
      ownerId: input.ownerSubject.id,
      title: titleFromMessage(input.prompt),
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
    // Child run, parentless by design: an inbound editor turn is a piece of
    // external work, never the mainline driver — children never enter the
    // live-root race, so no bind loop is needed and the settle lane will
    // later emit it as a session fact.
    await this.store.bindRun(
      scope,
      {
        sessionId: session.id,
        runId: input.run.id,
        runRole: 'child',
        parentRunId: null,
        sealedStrategy: 'agent',
        stopEpoch: session.stopEpoch
      },
      this.now()
    );
    // Non-item activity fact; idempotent by source event id.
    await this.runs.projectRunStarted(
      scope,
      session.id,
      { runId: input.run.id, runRole: 'child' },
      this.now()
    );
  }
}
