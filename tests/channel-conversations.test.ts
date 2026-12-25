import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { describe, expect, it } from 'vitest';
import { AgentRunService, InMemoryRunStore } from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import { ChannelError } from '@keeco/channels';
import {
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  createMemorySessionCore,
  type SessionActorRef,
  type SessionExecutionPort
} from '@keeco/session';
import {
  SessionChannelConversationStarter,
  collaborationTitleFromMessage
} from '../apps/api/src/channel-conversations.js';

/**
 * US11 channel entry (全入口收敛): the conversation starter bridge over the
 * UNIFIED session surface — one neutral Session per channel conversation
 * (alias 'channel', human owner minted explicitly), one input per message
 * under the deterministic token channel:{session}:{requestKey}, and the
 * conversationId = inputId contract the launcher relies on. Assertions pin:
 * validation bounds, the legacy title port, alias find-or-create convergence,
 * command-replay dedup (created=false, same input), digest conflict on the
 * same request key, honest service-lane actor shape, the single-scope
 * cross-tenant refusal, and the preflight service-actor gate ordering.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 */

const SCOPE = { tenantId: 'local', workspaceId: 'default' };

/** Scripted execution port: records intents (the ledger seam stays honest). */
class ScriptedPort implements SessionExecutionPort {
  readonly submitted: {
    idempotencyKey: string;
    sessionId: string;
    inputId: string;
    prompt: string;
    actorType: string;
    actorId: string;
  }[] = [];
  /** Admission-time intents: what the lane actually expressed, not just runs. */
  readonly preflighted: { kind: string; pluginSelection: 'omitted' | 'explicit' }[] = [];
  refuseAll = false;
  private seq = 0;

  async preflight(input: { actor: SessionActorRef; kind?: string; plugins?: unknown }) {
    this.preflighted.push({
      kind: input.kind ?? '',
      pluginSelection: 'plugins' in input ? 'explicit' : 'omitted'
    });
    if (this.refuseAll) return { ok: false as const, reason: 'model_unavailable' };
    return { ok: true as const };
  }

  async submitRun(input: {
    idempotencyKey: string;
    sessionId: string;
    inputId: string;
    prompt: string;
    actor: SessionActorRef;
    kind: 'advance' | 'steer' | 'queue' | 'context';
  }) {
    this.submitted.push({
      idempotencyKey: input.idempotencyKey,
      sessionId: input.sessionId,
      inputId: input.inputId,
      prompt: input.prompt,
      actorType: input.actor.type,
      actorId: input.actor.id
    });
    this.seq += 1;
    return { outcome: 'created' as const, runId: `run-${this.seq}` };
  }

  async cancelRun(tenantId: string, runId: string) {
    void tenantId;
    void runId;
    return true;
  }
}

interface Harness {
  starter: SessionChannelConversationStarter;
  service: SessionService;
  store: InMemorySessionStore;
  admission: InMemorySessionAdmission;
  port: ScriptedPort;
}

function harness(): Harness {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const port = new ScriptedPort();
  const service = new SessionService({ store, admission, execution: port });
  return {
    starter: new SessionChannelConversationStarter({ sessions: service, store, scope: SCOPE }),
    service,
    store,
    admission,
    port
  };
}

const BASE_REQUEST = {
  actor: { tenantId: 'local', userId: 'usr_test' },
  commandId: 'channel-event-telegram-acc-1',
  requestKey: 'channel-event-telegram-acc-1',
  sessionId: 'channel-session-telegram',
  triggerId: 'channel-event-telegram-acc-1',
  message: 'hello from the channel bridge'
};

describe('channel conversation starter over unified sessions (US11)', () => {
  it('submits /run arguments with the existing channel authority and preserves unknown commands', async () => {
    const h = harness();
    await h.starter.startConversation({ ...BASE_REQUEST, message: '/run inspect the repository' });
    expect(h.port.submitted[0]).toMatchObject({
      prompt: 'inspect the repository',
      actorType: 'service'
    });
    const other = harness();
    await other.starter.startConversation({ ...BASE_REQUEST, message: '/custom instructions' });
    expect(other.port.submitted[0]?.prompt).toBe('/custom instructions');
    await expect(
      h.starter.startConversation({ ...BASE_REQUEST, message: '/run' })
    ).rejects.toMatchObject({ code: 'channel_invalid' });
  });

  it('routes /queue through the Session queue instead of starting a second execution', async () => {
    const h = harness();
    await h.starter.startConversation(BASE_REQUEST);
    await h.starter.startConversation({
      ...BASE_REQUEST,
      commandId: 'next',
      requestKey: 'next',
      message: '/queue next task'
    });
    expect(h.port.submitted).toHaveLength(1);
    // The lane never expresses a plugin selection: both /run and /queue ride
    // the ordinary host defaults instead of an explicit empty list.
    expect(h.port.preflighted).toEqual([
      { kind: 'advance', pluginSelection: 'omitted' },
      { kind: 'queue', pluginSelection: 'omitted' }
    ]);
  });

  it('ports the legacy title derivation', () => {
    expect(collaborationTitleFromMessage('  hello\n world \u0007  ')).toBe('hello world');
    expect(collaborationTitleFromMessage('   ')).toBe('New conversation');
    const long = 'x'.repeat(200);
    const title = collaborationTitleFromMessage(long);
    expect([...title].length).toBe(60);
    expect(title.endsWith('…')).toBe(true);
  });

  it('admits into one unified session owned by the channel-mapped human; conversationId is the inputId', async () => {
    const h = harness();
    const admission = await h.starter.startConversation({ ...BASE_REQUEST });
    expect(admission.created).toBe(true);
    expect(admission.sessionId).toBe(BASE_REQUEST.sessionId);
    expect(admission.conversationId.length).toBeGreaterThan(0);
    // The alias resolves to exactly ONE session; its owner is the human, not
    // the service lane that submits.
    const alias = await h.store.resolveAlias('local', 'channel', BASE_REQUEST.sessionId);
    expect(alias).not.toBeNull();
    const session = await h.store.getSession({ tenantId: 'local' }, alias!.sessionId);
    expect(session).toMatchObject({
      tenantId: 'local',
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: 'usr_test',
      title: 'hello from the channel bridge'
    });
    const members = await h.store.listMemberships({ tenantId: 'local' }, alias!.sessionId);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({
      principalType: 'human',
      principalId: 'usr_test',
      role: 'owner'
    });
    // The submitting actor is the channel service lane; the run intent key
    // is the session-input idempotency key the launcher reads.
    expect(h.port.submitted).toHaveLength(1);
    expect(h.port.submitted[0]).toMatchObject({
      actorType: 'service',
      actorId: 'channel:channel-session-telegram',
      prompt: 'hello from the channel bridge'
    });
    expect(h.port.submitted[0]!.idempotencyKey).toBe(`session-input:${admission.conversationId}`);
  });

  it('replays exactly: same input, created=false; later turns converge on the SAME session', async () => {
    const h = harness();
    const first = await h.starter.startConversation({ ...BASE_REQUEST });
    const replay = await h.starter.startConversation({ ...BASE_REQUEST });
    expect(replay.created).toBe(false);
    expect(replay.conversationId).toBe(first.conversationId);
    expect(replay.sessionId).toBe(first.sessionId);
    // The replay submitted nothing new: one run intent for one message.
    expect(h.port.submitted).toHaveLength(1);
    // A different message (new command id) on the same channel conversation
    // is a new input in the SAME session — F03: with the first message's run
    // still live as the mainline root, the turn QUEUES (no second run
    // intent) until the root settles and the scheduler claims it.
    const turn = await h.starter.startConversation({
      ...BASE_REQUEST,
      commandId: 'channel-event-telegram-acc-2',
      requestKey: 'channel-event-telegram-acc-2',
      triggerId: 'channel-event-telegram-acc-2',
      message: 'second turn'
    });
    expect(turn.created).toBe(true);
    expect(turn.sessionId).toBe(first.sessionId);
    expect(turn.conversationId).not.toBe(first.conversationId);
    expect(h.port.submitted).toHaveLength(1);
    const alias = await h.store.resolveAlias('local', 'channel', BASE_REQUEST.sessionId);
    const inputs = await h.admission.listInputs({ tenantId: 'local' }, alias!.sessionId);
    expect(inputs).toHaveLength(2);
    expect(inputs.map((input) => input.status).sort()).toEqual(['queued', 'runtime_received']);
    const members = await h.store.listMemberships({ tenantId: 'local' }, alias!.sessionId);
    expect(members).toHaveLength(1);
  });

  it('concurrent webhooks for one channel conversation converge on ONE session', async () => {
    const h = harness();
    const [a, b] = await Promise.all([
      h.starter.startConversation({ ...BASE_REQUEST, message: 'race one' }),
      h.starter.startConversation({
        ...BASE_REQUEST,
        commandId: 'channel-event-telegram-acc-race',
        requestKey: 'channel-event-telegram-acc-race',
        triggerId: 'channel-event-telegram-acc-race',
        message: 'race two'
      })
    ]);
    expect(a.sessionId).toBe(b.sessionId);
    // One alias, one session, one owner — never two rows with one orphan.
    const alias = await h.store.resolveAlias('local', 'channel', BASE_REQUEST.sessionId);
    const sessions = [...h.store.sharedCore.sessions.values()].filter(
      (s) => s.tenantId === 'local'
    );
    expect(sessions).toHaveLength(1);
    expect(alias!.sessionId).toBe(sessions[0]!.id);
    const members = await h.store.listMemberships({ tenantId: 'local' }, alias!.sessionId);
    expect(members).toHaveLength(1);
    expect(a.conversationId).not.toBe(b.conversationId);
  });

  it('fails closed on a digest conflict for the same request key', async () => {
    const h = harness();
    await h.starter.startConversation({ ...BASE_REQUEST });
    await expect(
      h.starter.startConversation({ ...BASE_REQUEST, message: 'a different payload' })
    ).rejects.toBeInstanceOf(ChannelError);
    expect(h.port.submitted).toHaveLength(1);
  });

  it('maps a refused run to bounded channel_unavailable, never a fake admission', async () => {
    const h = harness();
    h.port.refuseAll = true;
    await expect(h.starter.startConversation({ ...BASE_REQUEST })).rejects.toMatchObject({
      code: 'channel_unavailable'
    });
  });

  it('enforces the legacy validation bounds', async () => {
    const h = harness();
    await expect(
      h.starter.startConversation({ ...BASE_REQUEST, message: '   ' })
    ).rejects.toMatchObject({ code: 'channel_invalid' });
    await expect(
      h.starter.startConversation({ ...BASE_REQUEST, commandId: 'x'.repeat(257) })
    ).rejects.toMatchObject({ code: 'channel_invalid' });
    await expect(
      h.starter.startConversation({ ...BASE_REQUEST, sessionId: 'x'.repeat(65) })
    ).rejects.toMatchObject({ code: 'channel_invalid' });
    await expect(
      h.starter.startConversation({ ...BASE_REQUEST, message: 'x'.repeat(65537) })
    ).rejects.toMatchObject({ code: 'channel_invalid' });
  });

  it('refuses a cross-tenant actor instead of laundering through the scoped surface', async () => {
    const h = harness();
    await expect(
      h.starter.startConversation({
        ...BASE_REQUEST,
        actor: { tenantId: 'other-tenant', userId: 'usr_test' }
      })
    ).rejects.toMatchObject({ code: 'channel_unavailable' });
  });
});

describe('preflight service-actor gate (US11 internal lanes)', () => {
  it('a service actor requires a durable binding; plugin requests stay refused', async () => {
    // The REAL adapter over a bare in-memory ledger (no model resolver):
    // refusals past the gate require a durable execution binding, which lets the
    // test pin the GATE ordering itself rather than a fake binding.
    const runStore = new InMemoryRunStore();
    const runs = new AgentRunService({
      store: runStore,
      targets: [],
      authority: 'channel-preflight-gate-test',
      scope: SCOPE,
      workerId: 'w1',
      makeId: (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2)}`
    });
    const port = createAgentRunSessionExecutionPort({
      recordedResults: recordedResultFacts,
      runs,
      runStore,
      workspaceId: SCOPE.workspaceId,
      nativeTools: []
    });
    const laneActor: SessionActorRef = {
      type: 'service',
      id: 'channel:channel-session-telegram',
      authorityCeiling: { tenantId: SCOPE.tenantId, workspaceId: SCOPE.workspaceId }
    };
    // No plugins: the lane is admitted past the actor gate (the later
    // missing_execution_binding is the durable-authority refusal).
    const admitted = await port.preflight({
      idempotencyKey: 'gate:service:no-plugins',
      prompt: 'p',
      actor: laneActor,
      plugins: []
    });
    expect(admitted).toMatchObject({ ok: false, reason: 'missing_execution_binding' });
    // With plugins: the gate itself refuses — plugin selection is a human
    // consent surface; no lane expands it on its own.
    const refused = await port.preflight({
      idempotencyKey: 'gate:service:with-plugins',
      prompt: 'p',
      actor: laneActor,
      plugins: [
        {
          installationId: 'inst-1',
          controlVersion: 1,
          operations: ['run']
        }
      ]
    });
    expect(refused).toMatchObject({ ok: false, reason: 'service_execution_grant_required' });
  });
});
