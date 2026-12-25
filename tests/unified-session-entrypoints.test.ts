/**
 * US11 item 1 (全入口链路表 gate): every PRODUCT entry that creates a Session
 * drives the ONE unified surface over a single shared core — channel inbound,
 * native agent executions, A2A peer tasks, ACP editor turns, workflow graph
 * executions, and the legacy collaboration REST/WS faces — each through its
 * real production adapter. The adversarial probe: the SAME raw key string is
 * fed to every entry's own key field; the alias source KIND is the namespace,
 * so six distinct sessions must emerge with pairwise-distinct (kind,
 * sourceId) aliases, correct human owners, and the right mainline discipline
 * (root for native/workflow, parentless child for the peer-protocol lanes,
 * input-id contract for the channel lane).
 *
 * The collaboration row rides slice (b)'s session-backed compat: the REST
 * create path mints ONE unified Session under a server-minted opaque handle
 * (the client never chooses the id), and the WS first-turn lane mints under
 * the DETERMINISTIC legacy digest handle — both land kind='collaboration'
 * aliases on the same shared core. No collaborations row is ever written.
 * Automations are by-design session-less background tasks.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';
import { mobileSessionContext } from '../apps/mobile/host/trusted-session-entries.js';
import { allowedSessionApplication } from './helpers/session-application.js';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  sessionDetailRoute,
  createMemorySessionCore,
  type MemorySessionCore,
  type SessionActorRef,
  type SessionExecutionPort
} from '@keeco/session';
import { SessionWorkflowProjection } from '@keeco/execution-plane';
import { SessionChannelConversationStarter } from '../apps/api/src/channel-conversations.js';
import { SessionNativeExecutionProjection } from '../apps/api/src/native-execution-session.js';
import { SessionA2AProjection, a2aConversationSourceId } from '../apps/api/src/a2a-session.js';
import { SessionAcpProjection, acpConversationSourceId } from '../apps/cli/src/acp-session.js';
import { CollaborationCompat } from './helpers/retired-api/collaboration-compat.js';

const TENANT = 'local';
const WORKSPACE = 'personal';
const SCOPE = { tenantId: TENANT, workspaceId: WORKSPACE };

/** The adversarial raw key, fed to EVERY entry's own key field. */
const RAW = 'collide/me:if:you:can';
/** The implicit-mint identity keyed against RAW (the WS first-turn lane). */
const COLLAB_IDENTITY = 'identity-collab-entry';
const COLLAB_HANDLE = `colb_${createHash('sha256')
  .update(`${COLLAB_IDENTITY}:${RAW}`)
  .digest('hex')
  .slice(0, 24)}`;
const A2A_SOURCE = a2aConversationSourceId('agent-echo', 'peer-1', RAW);
const ACP_SCOPE_KEY = `1|${TENANT}|${WORKSPACE}|user`;
const ACP_SOURCE = acpConversationSourceId('agent-editor', ACP_SCOPE_KEY, RAW);

const RUNS = {
  native: 'run-entry-native',
  a2a: 'run-entry-a2a',
  acp: 'run-entry-acp',
  workflow: 'run-entry-workflow'
} as const;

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

  async preflight(input: { actor: SessionActorRef }) {
    void input;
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
    return { outcome: 'created' as const, runId: `run-scripted-${this.submitted.length}` };
  }

  async cancelRun(tenantId: string, runId: string) {
    void tenantId;
    void runId;
    return true;
  }
}

interface Harness {
  core: MemorySessionCore;
  store: InMemorySessionStore;
  admission: InMemorySessionAdmission;
  service: SessionService;
  port: ScriptedPort;
  starter: SessionChannelConversationStarter;
  native: SessionNativeExecutionProjection;
  a2a: SessionA2AProjection;
  acp: SessionAcpProjection;
  workflow: SessionWorkflowProjection;
  collab: CollaborationCompat;
}

function harness(): Harness {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const port = new ScriptedPort();
  const service = new SessionService({ store, admission, execution: port });
  return {
    core,
    store,
    admission,
    service,
    port,
    starter: new SessionChannelConversationStarter({ sessions: service, store, scope: SCOPE }),
    native: new SessionNativeExecutionProjection({ store, admission }),
    a2a: new SessionA2AProjection({ store, admission }),
    acp: new SessionAcpProjection({ store, admission }),
    // No pool: the workflow lane runs on the honest fallback title — identity
    // comes from the alias, never the name lookup.
    workflow: new SessionWorkflowProjection({ store, admission }),
    // The legacy collaboration faces: the mint paths never touch the pool
    // (it serves only historical-row reads), so a stub keeps the seam honest.
    collab: new CollaborationCompat({
      store,
      pool: { query: async () => ({ rows: [] }) } as unknown as Pool,
      sessions: service
    })
  };
}

async function driveChannel(h: Harness) {
  return h.starter.startConversation({
    actor: { tenantId: TENANT, userId: 'usr-channel-human' },
    commandId: 'cmd-entry-1',
    requestKey: 'cmd-entry-1',
    sessionId: RAW,
    triggerId: 'trg-entry-1',
    message: 'hello from the channel lane'
  });
}

async function driveNative(h: Harness): Promise<void> {
  await h.native.projectTriggeredRun({
    run: { id: RUNS.native, tenantId: TENANT, workspaceId: WORKSPACE },
    conversationId: RAW,
    ownerUserId: 'usr-native-human',
    prompt: 'native launch prompt'
  });
}

async function driveA2a(h: Harness): Promise<void> {
  await h.a2a.projectPeerTask({
    run: { id: RUNS.a2a, tenantId: TENANT, workspaceId: WORKSPACE },
    agentKey: 'agent-echo',
    agent: { agentId: 'ag-echo', installationId: 'inst-echo' },
    peerKey: 'peer-1',
    contextId: RAW,
    ownerSubject: { kind: 'user', id: 'usr-a2a-human' },
    prompt: 'a2a peer prompt'
  });
}

async function driveAcp(h: Harness): Promise<void> {
  await h.acp.projectEditorTurn({
    run: { id: RUNS.acp, tenantId: TENANT, workspaceId: WORKSPACE },
    agentKey: 'agent-editor',
    agent: { agentId: 'ag-editor', installationId: 'inst-editor' },
    sessionKey: 'sess-entry-1',
    sessionId: RAW,
    scopeKey: ACP_SCOPE_KEY,
    ownerSubject: { kind: 'user', id: 'usr-acp-human' },
    prompt: 'acp editor prompt'
  });
}

async function driveWorkflow(h: Harness): Promise<void> {
  await h.workflow.projectSubmittedExecution({
    executionId: RAW,
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    workflowId: 'wf-entry-1',
    createdBy: 'usr-wf-human',
    runId: RUNS.workflow
  });
}

/** The legacy collaboration first-turn lane: the WS implicit mint keyed by RAW. */
async function driveCollab(h: Harness) {
  return h.collab.mintImplicit({
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    ownerId: 'usr-collab-human',
    identityKey: COLLAB_IDENTITY,
    requestKey: RAW,
    title: 'collab first turn'
  });
}

/** All six entries, one shared core, one adversarial raw key. */
async function driveAll(h: Harness): Promise<void> {
  await driveChannel(h);
  await driveNative(h);
  await driveA2a(h);
  await driveAcp(h);
  await driveWorkflow(h);
  await driveCollab(h);
}

describe('Session access across interaction surfaces', () => {
  it('binds pending operation reviews to the signed-in owner and never dispatches a run', async () => {
    const h = harness();
    const sessionId = newEntityId();
    const operationId = newEntityId();
    const actor = { tenantId: TENANT, userId: 'member', ownerId: 'local-owner' };
    await h.store.createSession({
      ...SCOPE,
      sessionId,
      ownerType: 'human',
      ownerId: actor.userId,
      title: 'Review',
      now: new Date()
    });
    const app = Fastify();
    let member = actor.userId;
    let authenticated = true;
    let maySend = true;
    app.addHook('preHandler', async (request) => {
      request.localActor = authenticated ? { ...actor, userId: member } : null;
    });
    const listOperationReviews = vi.fn(async () => ({ operations: [], reviewed: [] }));
    const resolvePendingOperation = vi.fn(async () => true);
    registerSessionRoutes(app, {
      application: {
        withPermissions: async (_actor, permissions, action) => {
          if (!maySend && permissions.includes('sessions.send'))
            throw Object.assign(new Error('denied'), { applicationPublicMessage: 'denied' });
          return action();
        }
      },
      service: h.service,
      store: h.store,
      admission: h.admission,
      workspaceId: WORKSPACE,
      resolveActor: () => ({ tenantId: TENANT, userId: member }),
      pendingOperations: { listOperationReviews, resolvePendingOperation }
    });
    const url = '/api/v1/sessions/' + sessionId + '/pending-operations';
    const resolve = (changes: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: url + '/resolve',
        payload: { operationId, decision: 'applied', evidence: ' receipt 123 ', ...changes }
      });
    try {
      expect((await app.inject({ url: url + '?accountId=other' })).json()).toEqual({
        operations: [],
        reviewed: []
      });
      expect(listOperationReviews).toHaveBeenCalledWith(sessionId, actor.ownerId);
      for (const change of [
        { accountId: 'other' },
        { operationId: 'unknown' },
        { evidence: '  ' },
        { evidence: 'x'.repeat(501) },
        { decision: 'not-applied' },
        { decision: 'release', acknowledgeRisk: false }
      ])
        expect((await resolve(change)).statusCode).toBe(400);
      authenticated = false;
      expect((await resolve({})).statusCode).toBe(403);
      authenticated = true;
      member = 'outsider';
      expect((await app.inject({ url })).statusCode).toBe(403);
      expect((await resolve({})).statusCode).toBe(403);
      member = actor.userId;
      maySend = false;
      expect((await app.inject({ url })).statusCode).toBe(200);
      expect((await resolve({})).statusCode).toBe(403);
      expect(resolvePendingOperation).not.toHaveBeenCalled();
      maySend = true;
      expect((await resolve({ decision: 'release', acknowledgeRisk: true })).statusCode).toBe(200);
      expect(resolvePendingOperation).toHaveBeenCalledWith(sessionId, actor.ownerId, {
        operationId,
        decision: 'release',
        acknowledgeRisk: true,
        evidence: 'receipt 123'
      });
      resolvePendingOperation.mockResolvedValueOnce(false);
      expect((await resolve({})).statusCode).toBe(409);
      expect(h.port.submitted).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('returns only the linked membership reading this session, independently of the account home', async () => {
    const h = harness();
    await driveChannel(h);
    const sessionId = (await h.store.resolveAlias(TENANT, 'channel', RAW))!.sessionId;
    const home = { tenantId: 'home', userId: 'home-user' };
    const viewer = { tenantId: TENANT, userId: 'linked-editor' };
    await h.store.addMembership({
      tenantId: TENANT,
      sessionId,
      principalType: 'human',
      principalId: viewer.userId,
      role: 'editor',
      historyGrant: true,
      now: new Date()
    });
    const app = Fastify();
    app.addHook('preHandler', async (request) => {
      request.resourceActors = [home, viewer];
    });
    registerSessionRoutes(app, {
      application: allowedSessionApplication,
      service: h.service,
      store: h.store,
      admission: h.admission,
      workspaceId: WORKSPACE,
      resolveActor: () => viewer
    });
    try {
      const url = '/api/v1/sessions/' + sessionId + '?tenantId=home&userId=home-user';
      const page = await app.inject({ url });
      expect(page.statusCode, page.body).toBe(200);
      expect(page.json().session.viewer).toEqual(viewer);
      expect(page.body).not.toContain(home.userId);
      await h.store.removeMembership(SCOPE, sessionId, 'human', viewer.userId, new Date());
      expect((await app.inject({ url })).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('keeps channel and ACP ownership, history grants and revocation across HTTP and mobile reads', async () => {
    const h = harness();
    await driveChannel(h);
    await driveAcp(h);
    const channel = (await h.store.resolveAlias(TENANT, 'channel', RAW))!.sessionId;
    const editor = (await h.store.resolveAlias(TENANT, 'acp', ACP_SOURCE))!.sessionId;
    const app = Fastify();
    let userId = 'usr-channel-human';
    registerSessionRoutes(app, {
      application: allowedSessionApplication,
      service: h.service,
      store: h.store,
      admission: h.admission,
      workspaceId: WORKSPACE,
      resolveActor: () => ({ tenantId: TENANT, userId })
    });
    const http = (id: string) => app.inject({ url: '/api/v1/sessions/' + id });
    const mobile = async (sessionId: string) => {
      const ctx = await mobileSessionContext(
        {
          sessions: h.store,
          admission: h.admission,
          projects: { sessionProjects: async () => ({}) }
        },
        async () => ({
          kind: 'local-owner',
          ownerId: 'owner-' + userId,
          deviceId: 'device',
          deviceName: 'test',
          accountLinks: [],
          scope: { tenantId: TENANT, userId, status: 'active' }
        }),
        Date.now,
        () => undefined
      );
      return sessionDetailRoute.handler(
        { ...ctx, service: h.service },
        { params: { sessionId }, query: {}, body: undefined }
      );
    };
    try {
      for (const [owner, id, other] of [
        ['usr-channel-human', channel, editor],
        ['usr-acp-human', editor, channel]
      ] as const) {
        userId = owner;
        const page = await http(id);
        expect(page.statusCode, page.body).toBe(200);
        expect(page.json()).toMatchObject({ session: { id }, role: 'owner' });
        expect(JSON.parse(JSON.stringify(await mobile(id)))).toEqual(page.json());
        expect((await http(other)).statusCode).toBe(403);
        await expect(mobile(other)).rejects.toMatchObject({
          status: 403,
          code: 'permission_denied'
        });
      }
      await h.store.addMembership({
        tenantId: TENANT,
        sessionId: channel,
        principalType: 'human',
        principalId: userId,
        role: 'viewer',
        historyGrant: false,
        historyFromInputSeq: 2,
        now: new Date()
      });
      const limited = await http(channel);
      expect(limited.json()).toMatchObject({ role: 'viewer', inputs: [] });
      expect(limited.body).not.toContain('hello from the channel lane');
      const list = await app.inject({ url: '/api/v1/sessions' });
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json().sessions).toContainEqual(expect.objectContaining({ id: channel }));
      expect(list.body).not.toContain('hello from the channel lane');
      await expect(mobile(channel)).rejects.toMatchObject({ status: 403 });
      await h.store.removeMembership(SCOPE, channel, 'human', userId, new Date());
      expect((await http(channel)).statusCode).toBe(403);
      userId = 'usr-channel-human';
      expect((await http(channel)).json().inputs).toMatchObject([
        { text: 'hello from the channel lane' }
      ]);
      const named = await app.inject({
        method: 'POST',
        url: '/api/v1/sessions',
        payload: { commandKey: 'choose-explicit-name', title: '协作安排' }
      });
      expect(named.statusCode, named.body).toBe(201);
      expect(await h.store.getSession(SCOPE, named.json().sessionId)).toMatchObject({
        title: '协作安排',
        titleSource: 'manual'
      });
    } finally {
      await app.close();
    }
  });
});

describe('US11 entrypoint chain — six entries, one Session surface', () => {
  it('the SAME raw key lands six distinct aliases and sessions; the kind IS the namespace', async () => {
    const h = harness();
    await driveAll(h);
    expect(h.core.sessions.size).toBe(6);
    const channel = await h.store.resolveAlias(TENANT, 'channel', RAW);
    const native = await h.store.resolveAlias(TENANT, 'agent-execution', RAW);
    const a2a = await h.store.resolveAlias(TENANT, 'a2a', A2A_SOURCE);
    const acp = await h.store.resolveAlias(TENANT, 'acp', ACP_SOURCE);
    const workflow = await h.store.resolveAlias(TENANT, 'workflow', RAW);
    const collab = await h.store.resolveAlias(TENANT, 'collaboration', COLLAB_HANDLE);
    const ids = [channel, native, a2a, acp, workflow, collab].map((row) => row!.sessionId);
    expect(new Set(ids).size).toBe(6);
    // The identical sourceId string under two different kinds never crosses:
    // the channel and workflow rows share RAW verbatim and stay distinct.
    expect(channel!.sessionId).not.toBe(workflow!.sessionId);
    expect(await h.store.resolveAlias(TENANT, 'a2a', ACP_SOURCE)).toBeNull();
    expect(await h.store.resolveAlias(TENANT, 'workflow', A2A_SOURCE)).toBeNull();
    // The collaboration lane never exposes the RAW key as its alias id: its
    // namespace is the digest handle (or a server-minted opaque handle).
    expect(await h.store.resolveAlias(TENANT, 'collaboration', RAW)).toBeNull();
    expect(await h.store.resolveAlias(TENANT, 'channel', COLLAB_HANDLE)).toBeNull();

    // Every entry is owned by its accountable HUMAN principal (never the
    // projecting lane), each entry its own owner.
    const owners: [string, string][] = [
      [channel!.sessionId, 'usr-channel-human'],
      [native!.sessionId, 'usr-native-human'],
      [a2a!.sessionId, 'usr-a2a-human'],
      [acp!.sessionId, 'usr-acp-human'],
      [workflow!.sessionId, 'usr-wf-human'],
      [collab!.sessionId, 'usr-collab-human']
    ];
    for (const [sessionId, ownerId] of owners) {
      const session = await h.store.getSession({ tenantId: TENANT }, sessionId);
      expect(session).toMatchObject({
        tenantId: TENANT,
        workspaceId: WORKSPACE,
        ownerType: 'human',
        ownerId
      });
    }

    // Mainline discipline: native and workflow roots hold the mainline; peer
    // tasks are parentless children that never enter the live-root race; the
    // channel lane rides the SAME unified admission as the composer — its
    // advance binds the conversation's mainline through the deliver seam
    // (uniform entry: no channel-specific mainline exemption, and no
    // channel-shaped second authority either).
    expect((await h.store.getSession({ tenantId: TENANT }, native!.sessionId))!.mainRunId).toBe(
      RUNS.native
    );
    expect((await h.store.getSession({ tenantId: TENANT }, workflow!.sessionId))!.mainRunId).toBe(
      RUNS.workflow
    );
    expect((await h.store.getSession({ tenantId: TENANT }, a2a!.sessionId))!.mainRunId).toBeNull();
    expect((await h.store.getSession({ tenantId: TENANT }, acp!.sessionId))!.mainRunId).toBeNull();
    expect((await h.store.getSession({ tenantId: TENANT }, channel!.sessionId))!.mainRunId).toBe(
      'run-scripted-1'
    );
    expect(h.core.runs.bindingOf(RUNS.native)).toMatchObject({
      runRole: 'root',
      parentRunId: null
    });
    expect(h.core.runs.bindingOf(RUNS.workflow)).toMatchObject({
      runRole: 'root',
      parentRunId: null
    });
    expect(h.core.runs.bindingOf(RUNS.a2a)).toMatchObject({ runRole: 'child', parentRunId: null });
    expect(h.core.runs.bindingOf(RUNS.acp)).toMatchObject({ runRole: 'child', parentRunId: null });
    expect(h.core.runs.liveRootOf(native!.sessionId)).toMatchObject({ runId: RUNS.native });
    expect(h.core.runs.liveRootOf(a2a!.sessionId)).toBeNull();

    // Roster facts: owner everywhere; pinned peer-protocol agents join at
    // editor; the native/workflow lanes seal identity in the run binding
    // (same stance as their PG suites).
    for (const [sessionId, expected] of [
      [channel!.sessionId, 1],
      [native!.sessionId, 1],
      [a2a!.sessionId, 2],
      [acp!.sessionId, 2],
      [workflow!.sessionId, 1],
      [collab!.sessionId, 1]
    ] as const) {
      expect(await h.store.listMemberships({ tenantId: TENANT }, sessionId)).toHaveLength(expected);
    }
    const a2aMembers = await h.store.listMemberships({ tenantId: TENANT }, a2a!.sessionId);
    expect(a2aMembers.some((m) => m.principalType === 'agent' && m.role === 'editor')).toBe(true);

    // The peer lanes and the graph lane each record one run.started fact;
    // the channel lane records its input acceptance through admission.
    for (const sessionId of [a2a!.sessionId, acp!.sessionId, workflow!.sessionId]) {
      const { events } = await h.store.listEvents({ tenantId: TENANT }, sessionId, { limit: 100 });
      expect(events.filter((event) => event.type === 'run.started')).toHaveLength(1);
    }
    const channelEvents = await h.store.listEvents({ tenantId: TENANT }, channel!.sessionId, {
      limit: 100
    });
    expect(channelEvents.events.length).toBeGreaterThan(0);
  });

  it('the channel conversationId is the unified inputId — the launcher seam holds across entries', async () => {
    const h = harness();
    const admission = await driveChannel(h);
    expect(admission.created).toBe(true);
    expect(admission.sessionId).toBe(RAW);
    expect(h.port.submitted).toHaveLength(1);
    expect(h.port.submitted[0]!.idempotencyKey).toBe(`session-input:${admission.conversationId}`);
    expect(h.port.submitted[0]!.actorId).toBe(`channel:${RAW}`);
  });

  it('re-driving every entry converges: no second session, stable aliases, channel replay created=false', async () => {
    const h = harness();
    await driveAll(h);
    const before = {
      channel: (await h.store.resolveAlias(TENANT, 'channel', RAW))!.sessionId,
      native: (await h.store.resolveAlias(TENANT, 'agent-execution', RAW))!.sessionId,
      a2a: (await h.store.resolveAlias(TENANT, 'a2a', A2A_SOURCE))!.sessionId,
      acp: (await h.store.resolveAlias(TENANT, 'acp', ACP_SOURCE))!.sessionId,
      workflow: (await h.store.resolveAlias(TENANT, 'workflow', RAW))!.sessionId,
      collab: (await h.store.resolveAlias(TENANT, 'collaboration', COLLAB_HANDLE))!.sessionId
    };
    const firstChannel = await driveChannel(h);
    // The native replay re-binds the same run it already seated as the live
    // root — twin parity with the PG partial index (no-op 'bound', not a
    // lost race), so this must not throw.
    await driveNative(h);
    await driveA2a(h);
    await driveAcp(h);
    await driveWorkflow(h);
    const collabReplay = await driveCollab(h);
    expect(collabReplay.created).toBe(false);
    expect(h.core.sessions.size).toBe(6);
    expect((await h.store.resolveAlias(TENANT, 'channel', RAW))!.sessionId).toBe(before.channel);
    expect((await h.store.resolveAlias(TENANT, 'agent-execution', RAW))!.sessionId).toBe(
      before.native
    );
    expect((await h.store.resolveAlias(TENANT, 'a2a', A2A_SOURCE))!.sessionId).toBe(before.a2a);
    expect((await h.store.resolveAlias(TENANT, 'acp', ACP_SOURCE))!.sessionId).toBe(before.acp);
    expect((await h.store.resolveAlias(TENANT, 'workflow', RAW))!.sessionId).toBe(before.workflow);
    expect((await h.store.resolveAlias(TENANT, 'collaboration', COLLAB_HANDLE))!.sessionId).toBe(
      before.collab
    );
    // The channel replay returns the stored receipt: same input, created=false.
    const replay = await driveChannel(h);
    expect(replay.created).toBe(false);
    expect(replay.conversationId).toBe(firstChannel.conversationId);
    expect(h.port.submitted).toHaveLength(1);
    // Membership re-adds are conflict-noops: the roster does not grow.
    expect(await h.store.listMemberships({ tenantId: TENANT }, before.a2a)).toHaveLength(2);
    const { events } = await h.store.listEvents({ tenantId: TENANT }, before.workflow, {
      limit: 100
    });
    expect(events.filter((event) => event.type === 'run.started')).toHaveLength(1);
  });

  it('a2a service principals own service sessions; the pinned agent still rosters', async () => {
    const h = harness();
    await h.a2a.projectPeerTask({
      run: { id: 'run-entry-svc', tenantId: TENANT, workspaceId: WORKSPACE },
      agentKey: 'agent-echo',
      agent: { agentId: 'ag-echo', installationId: 'inst-echo' },
      peerKey: 'peer-1',
      contextId: 'svc-relay-context',
      ownerSubject: { kind: 'service', id: 'svc-peer-relay' },
      prompt: 'service principal peer prompt'
    });
    const alias = await h.store.resolveAlias(
      TENANT,
      'a2a',
      a2aConversationSourceId('agent-echo', 'peer-1', 'svc-relay-context')
    );
    expect(alias).not.toBeNull();
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session).toMatchObject({ ownerType: 'service', ownerId: 'svc-peer-relay' });
    const members = await h.store.listMemberships({ tenantId: TENANT }, alias!.sessionId);
    expect(members).toHaveLength(2);
    expect(
      members.some((m) => m.principalType === 'service' && m.principalId === 'svc-peer-relay')
    ).toBe(true);
    expect(members.some((m) => m.principalType === 'agent' && m.role === 'editor')).toBe(true);
  });

  it('the collaboration create path mints server-owned handles; the implicit lane digests identity', async () => {
    const h = harness();
    // The REST create path: the client supplies a TITLE only — the handle is
    // a server-minted opaque id that leaks none of the adversarial key.
    const minted = await h.collab.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: 'usr-collab-explicit',
      title: `explicit ${RAW}`
    });
    expect(minted.handle).not.toBe(RAW);
    expect(minted.handle).not.toContain(RAW);
    expect(minted.envelope).toMatchObject({
      collaborationId: minted.handle,
      sessionId: minted.sessionId,
      tenantId: TENANT,
      workspaceId: WORKSPACE
    });
    const alias = await h.store.resolveAlias(TENANT, 'collaboration', minted.handle);
    expect(alias!.sessionId).toBe(minted.sessionId);
    expect(await h.store.getSession({ tenantId: TENANT }, minted.sessionId)).toMatchObject({
      ownerType: 'human',
      ownerId: 'usr-collab-explicit'
    });
    // The WS first-turn lane: the deterministic digest handle converges on ONE
    // session across replays; a different request key diverges cleanly.
    const first = await driveCollab(h);
    expect(first.created).toBe(true);
    expect(first.handle).toBe(COLLAB_HANDLE);
    const replay = await driveCollab(h);
    expect(replay.created).toBe(false);
    expect(replay.handle).toBe(first.handle);
    expect(replay.sessionId).toBe(first.sessionId);
    const other = await h.collab.mintImplicit({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: 'usr-collab-human',
      identityKey: COLLAB_IDENTITY,
      requestKey: 'a-different-request-key',
      title: 'collab first turn'
    });
    expect(other.created).toBe(true);
    expect(other.sessionId).not.toBe(first.sessionId);
    expect(h.core.sessions.size).toBe(3);
    expect(await h.store.listMemberships({ tenantId: TENANT }, first.sessionId)).toHaveLength(1);
  });
});
