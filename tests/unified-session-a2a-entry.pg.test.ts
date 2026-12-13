/**
 * US11 inbound peer-protocol entry (migration map §2): 对端任务作为 Session
 * 的 child Run + 参与者事实. Three describes: (1) the projection over the
 * REAL SqlSessionStore/PgSessionAdmission twins and REAL agent_runs rows —
 * conversation-key convergence, parentless child discipline (a peer task
 * never touches the live-mainline slot), participant facts, replay
 * idempotency, honest run_already_bound; (2) the REAL A2A inbound server
 * glue with a scripted projection — projection after the durable intent +
 * task binding, intent replay re-projects the same run, projection failure
 * surfaces honestly while the accept stays durable (retry heals), B08
 * routeRun fires; (3) the plugin boundary forwarding — defineA2AProtocolPlugin
 * passes routeRun AND sessionProjection to the inbound service (routeRun was
 * previously dropped at this boundary — spread silently bypassed the missing
 * deps field).
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the PG describe skips silently without .local/test-database.yaml.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { PgSessionAdmission, pgSessionStore, type SqlSessionStore } from '@keeco/session';
import { Context } from '@keeco/cordis';
import { Role } from '@a2a-js/sdk';
import type { SendMessageRequest } from '@a2a-js/sdk';
import { ServerCallContext } from '@a2a-js/sdk/server';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import {
  A2A_PRINCIPAL_STATE_KEY,
  A2AInboundService,
  InMemoryA2AProtocolStore,
  defineA2AProtocolPlugin,
  sessionExecutionPrincipalOf,
  type A2AAuthorizationPort,
  type A2ACardSource,
  type A2APublishedAgent,
  type A2ASessionProjection,
  type A2ATransportPrincipal
} from '@keeco/protocol-a2a';
import { SessionA2AProjection, a2aConversationSourceId } from '../apps/api/src/a2a-session.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TENANT = 'tenant-a2a-entry';
const WORKSPACE = 'ws-1';

async function freshSchema(): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `a2a_entry_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return pool;
}

interface Harness {
  pool: Pool;
  store: SqlSessionStore;
  admission: PgSessionAdmission;
  projection: SessionA2AProjection;
}

async function harness(): Promise<Harness> {
  const pool = await freshSchema();
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  return { pool, store, admission, projection: new SessionA2AProjection({ store, admission }) };
}

/** A real pending agent_runs row — the durable fact the projection binds. */
async function insertRun(pool: Pool, id: string): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'a2a-entry-test', $4, 'digest', 'pending',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [id, TENANT, WORKSPACE, `a2a-test:${id}`]
  );
}

const AGENT_PIN = { agentId: 'agent-a2a', installationId: 'inst-a2a' };
const OWNER = { kind: 'user' as const, id: 'usr-a2a' };

function peerTask(input: {
  runId: string;
  agentKey?: string;
  peerKey?: string;
  contextId?: string;
  owner?: { kind: 'user' | 'service'; id: string };
  prompt?: string;
  agent?: { agentId: string; installationId: string } | null;
}) {
  return {
    run: { id: input.runId, tenantId: TENANT, workspaceId: WORKSPACE },
    agentKey: input.agentKey ?? 'echo',
    agent: input.agent === undefined ? AGENT_PIN : input.agent,
    peerKey: input.peerKey ?? 'peer:user-alice',
    contextId: input.contextId ?? 'ctx-1',
    ownerSubject: input.owner ?? OWNER,
    prompt: input.prompt ?? '  peer asks:   summarize the ledger '
  };
}

describePg('US11 a2a session projection (peer task = child Run + participant facts)', () => {
  it('converges one Session per conversation with roster facts and a parentless child run', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectPeerTask(peerTask({ runId }));
    const alias = await h.store.resolveAlias(
      TENANT,
      'a2a',
      a2aConversationSourceId('echo', 'peer:user-alice', 'ctx-1')
    );
    expect(alias).not.toBeNull();
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session).toMatchObject({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerType: 'human',
      ownerId: 'usr-a2a',
      title: 'peer asks: summarize the ledger',
      mainRunId: null
    });
    // Participant facts: the boundary principal owns; the pinned executing
    // agent joins at the smallest scope (no history grant, boundary at "now").
    const members = await h.store.listMemberships({ tenantId: TENANT }, alias!.sessionId);
    expect(members).toHaveLength(2);
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: 'human',
          principalId: 'usr-a2a',
          role: 'owner'
        }),
        expect.objectContaining({
          principalType: 'agent',
          principalId: 'agent-a2a',
          role: 'editor',
          historyGrant: false
        })
      ])
    );
    const row = await h.pool.query<{ run_role: string; parent_run_id: string | null }>(
      `SELECT run_role, parent_run_id FROM agent_runs WHERE id = $1`,
      [runId]
    );
    expect(row.rows[0]).toMatchObject({ run_role: 'child', parent_run_id: null });
    const started = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_events WHERE session_id = $1 AND type = 'run.started'`,
      [alias!.sessionId]
    );
    expect(Number(started.rows[0]!.count)).toBe(1);
  });

  it('a second task in the same conversation binds another child — never a mainline', async () => {
    const h = await harness();
    const first = newEntityId();
    const second = newEntityId();
    await insertRun(h.pool, first);
    await insertRun(h.pool, second);
    await h.projection.projectPeerTask(peerTask({ runId: first }));
    await h.projection.projectPeerTask(peerTask({ runId: second, prompt: 'second question' }));
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(1);
    const rows = await h.pool.query<{ id: string; run_role: string; parent_run_id: string | null }>(
      `SELECT id, run_role, parent_run_id FROM agent_runs WHERE id IN ($1, $2)`,
      [first, second]
    );
    expect(rows.rows.map((r) => r.run_role).sort()).toEqual(['child', 'child']);
    // Peer tasks never enter the live-mainline slot (F03 root discipline).
    const liveRoots = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_runs
       WHERE run_role IN ('root', 'continuation') AND parent_run_id IS NULL
         AND status IN ('pending', 'running', 'canceling')`
    );
    expect(Number(liveRoots.rows[0]!.count)).toBe(0);
    const alias = await h.store.resolveAlias(
      TENANT,
      'a2a',
      a2aConversationSourceId('echo', 'peer:user-alice', 'ctx-1')
    );
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session!.mainRunId).toBeNull();
  });

  it('namespaces conversation keys by endpoint and peer — same contextId, different sessions', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectPeerTask(peerTask({ runId, agentKey: 'echo' }));
    const otherEndpoint = newEntityId();
    await insertRun(h.pool, otherEndpoint);
    await h.projection.projectPeerTask(peerTask({ runId: otherEndpoint, agentKey: 'math' }));
    const otherPeer = newEntityId();
    await insertRun(h.pool, otherPeer);
    await h.projection.projectPeerTask(peerTask({ runId: otherPeer, peerKey: 'peer:user-bob' }));
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(3);
  });

  it('machine principals own their conversations as service principals', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectPeerTask(
      peerTask({ runId, owner: { kind: 'service', id: 'svc-machine' } })
    );
    const alias = await h.store.resolveAlias(
      TENANT,
      'a2a',
      a2aConversationSourceId('echo', 'peer:user-alice', 'ctx-1')
    );
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session!.ownerType).toBe('service');
    expect(session!.ownerId).toBe('svc-machine');
  });

  it('free agents leave no roster row — provenance stays in the run facts', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectPeerTask(peerTask({ runId, agent: null }));
    const alias = await h.store.resolveAlias(
      TENANT,
      'a2a',
      a2aConversationSourceId('echo', 'peer:user-alice', 'ctx-1')
    );
    const members = await h.store.listMemberships({ tenantId: TENANT }, alias!.sessionId);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ principalType: 'human', principalId: 'usr-a2a' });
    const row = await h.pool.query<{ session_id: string | null }>(
      `SELECT session_id FROM agent_runs WHERE id = $1`,
      [runId]
    );
    expect(row.rows[0]!.session_id).toBe(alias!.sessionId);
  });

  it('replaying the same task projects nothing new', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectPeerTask(peerTask({ runId }));
    await h.projection.projectPeerTask(peerTask({ runId }));
    const members = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_memberships WHERE principal_type = 'agent'`
    );
    expect(Number(members.rows[0]!.count)).toBe(1);
    const started = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_events WHERE type = 'run.started'`
    );
    expect(Number(started.rows[0]!.count)).toBe(1);
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(1);
  });

  it('fails honestly when the run already belongs to another session', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectPeerTask(peerTask({ runId, contextId: 'ctx-a' }));
    await expect(
      h.projection.projectPeerTask(peerTask({ runId, contextId: 'ctx-b' }))
    ).rejects.toMatchObject({ code: 'run_already_bound' });
  });
});

// ---- Inbound server glue -----------------------------------------------------------------

const PRINCIPAL: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-a2a',
  tenantId: TENANT,
  workspaceId: WORKSPACE,
  authenticatedBy: 'http-session'
};

const ECHO_AGENT: A2APublishedAgent = {
  agentKey: 'echo',
  name: 'Echo Agent',
  description: 'Deterministic echo agent for the a2a entry suite',
  version: '1.0.0',
  skills: [{ id: 'echo', name: 'Echo', description: 'Echoes the prompt', tags: ['test'] }],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  tools: ['test.echo'],
  agent: null
};

interface ProjectionSpy {
  readonly projection: A2ASessionProjection;
  readonly calls: Parameters<A2ASessionProjection['projectPeerTask']>[0][];
  fail(): void;
  heal(): void;
}

function spyProjection(): ProjectionSpy {
  const calls: Parameters<A2ASessionProjection['projectPeerTask']>[0][] = [];
  let failing = false;
  return {
    projection: {
      async projectPeerTask(input) {
        // Recorded even when failing: the durable accept stands.
        calls.push(input);
        if (failing) throw new Error('projection failed');
      }
    },
    calls,
    fail() {
      failing = true;
    },
    heal() {
      failing = false;
    }
  };
}

interface InboundHarness {
  readonly spy: ProjectionSpy;
  readonly routed: { id: string; tenantId: string }[];
  readonly runService: AgentRunService;
  send(messageId: string, text: string, contextId?: string): Promise<unknown>;
  close(): Promise<void>;
}

async function inboundHarness(): Promise<InboundHarness> {
  const spy = spyProjection();
  const routed: { id: string; tenantId: string }[] = [];
  const runStore = new InMemoryRunStore();
  const runService = new AgentRunService({
    store: runStore,
    targets: [
      new LocalTrustedTarget(
        new ScriptedModelAdapter([{ content: 'a2a-entry-reply', toolCalls: [] }]),
        builtinTestCapabilities()
      )
    ],
    authority: 'a2a-entry-test',
    scope: { tenantId: TENANT, workspaceId: WORKSPACE },
    workerId: 'w1',
    leaseTtlMs: 60_000
  });
  const authorization: A2AAuthorizationPort = {
    async authenticate() {
      return PRINCIPAL;
    },
    async authorize() {
      return { allowed: true };
    },
    executionPrincipalOf: sessionExecutionPrincipalOf
  };
  const agents: A2ACardSource = {
    async listPublishedAgents() {
      return [ECHO_AGENT];
    }
  };
  const inbound = new A2AInboundService({
    agents,
    authorization,
    runService,
    runStore,
    protocolStore: new InMemoryA2AProtocolStore(),
    sessionProjection: spy.projection,
    routeRun: async (run) => {
      routed.push(run);
      return 'legacy';
    },
    config: {
      baseUrl: 'http://127.0.0.1:1/a2a',
      blockingWaitMs: 2_000,
      pollIntervalMs: 10,
      kickExecution: () => void runService.drain(50)
    }
  });
  await inbound.start();
  cleanup.push(async () => {
    await inbound.close();
  });
  const handler = inbound.handlerFor('echo');
  if (!handler) throw new Error('echo agent not published');
  const context = new ServerCallContext({
    state: new Map<string, unknown>([[A2A_PRINCIPAL_STATE_KEY, PRINCIPAL]])
  });
  return {
    spy,
    routed,
    runService,
    async send(messageId, text, contextId) {
      const params = {
        tenant: '',
        message: {
          messageId,
          contextId: contextId ?? '',
          taskId: '',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'text' as const, value: text },
              metadata: undefined,
              filename: '',
              mediaType: ''
            }
          ],
          metadata: {},
          extensions: [],
          referenceTaskIds: []
        },
        metadata: {},
        configuration: {
          acceptedOutputModes: ['text/plain'],
          taskPushNotificationConfig: undefined,
          returnImmediately: false
        }
      };
      return handler.sendMessage(params as SendMessageRequest, context);
    },
    async close() {
      await inbound.close();
    }
  };
}

describePg('US11 a2a inbound glue (projection after the durable accept)', () => {
  it('projects the accepted task with its conversation facts', async () => {
    const h = await inboundHarness();
    const result = await h.send('m-spy-1', 'peer asks: summarize the ledger');
    expect(result).toBeTruthy();
    expect(h.spy.calls).toHaveLength(1);
    const call = h.spy.calls[0]!;
    expect(call).toMatchObject({
      agentKey: 'echo',
      agent: null,
      ownerSubject: { kind: 'user', id: 'user-a2a' },
      prompt: 'peer asks: summarize the ledger'
    });
    expect(call.peerKey).toContain('user-a2a');
    expect(call.contextId).not.toBe('');
    expect(call.run).toMatchObject({ tenantId: TENANT, workspaceId: WORKSPACE });
  });

  it('a duplicate send replays the intent and re-projects the SAME run', async () => {
    const h = await inboundHarness();
    await h.send('m-spy-2', 'first delivery lost');
    await h.send('m-spy-2', 'first delivery lost');
    expect(h.spy.calls).toHaveLength(2);
    expect(h.spy.calls[0]!.run.id).toBe(h.spy.calls[1]!.run.id);
    expect(h.spy.calls[0]!.contextId).toBe(h.spy.calls[1]!.contextId);
  });

  it('a projection failure fails the send honestly after the durable accept — retry heals', async () => {
    const h = await inboundHarness();
    h.spy.fail();
    await expect(h.send('m-spy-3', 'will fail projection')).rejects.toThrow('projection failed');
    // The durable accept stands (the intent recorded the call before throwing).
    expect(h.spy.calls).toHaveLength(1);
    h.spy.heal();
    // The failed attempt threw BEFORE kickExecution, so its run never advanced
    // and the replay's duplicate path does not kick either — the ledger lease
    // loop (drain) is what advances it, exactly like the real dispatch loop.
    await h.runService.drain(50);
    const healed = await h.send('m-spy-3', 'will fail projection');
    expect(healed).toBeTruthy();
    expect(h.spy.calls).toHaveLength(2);
    expect(h.spy.calls[0]!.run.id).toBe(h.spy.calls[1]!.run.id);
  });

  it('fires the composed B08 route hook for the accepted run', async () => {
    const h = await inboundHarness();
    await h.send('m-spy-4', 'route me');
    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]).toMatchObject({ tenantId: TENANT });
  });
});

// ---- Plugin boundary forwarding -----------------------------------------------------------

describePg('US11 a2a plugin boundary forwards routeRun and sessionProjection', () => {
  it('both hooks reach the inbound service through defineA2AProtocolPlugin', async () => {
    const spy = spyProjection();
    const routed: { id: string; tenantId: string }[] = [];
    const runStore = new InMemoryRunStore();
    const runService = new AgentRunService({
      store: runStore,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([{ content: 'a2a-plugin-reply', toolCalls: [] }]),
          builtinTestCapabilities()
        )
      ],
      authority: 'a2a-entry-test',
      scope: { tenantId: TENANT, workspaceId: WORKSPACE },
      workerId: 'w1',
      leaseTtlMs: 60_000
    });
    const authorization: A2AAuthorizationPort = {
      async authenticate() {
        return PRINCIPAL;
      },
      async authorize() {
        return { allowed: true };
      },
      executionPrincipalOf: sessionExecutionPrincipalOf
    };
    const agents: A2ACardSource = {
      async listPublishedAgents() {
        return [ECHO_AGENT];
      }
    };
    const cordis = new Context();
    const fiber = cordis.plugin(
      defineA2AProtocolPlugin(
        {
          agents,
          authorization,
          runService,
          routeRun: async (run) => {
            routed.push(run);
            return 'legacy';
          },
          sessionProjection: spy.projection,
          runStore,
          protocolStore: new InMemoryA2AProtocolStore()
        },
        {
          baseUrl: 'http://127.0.0.1:1/a2a',
          blockingWaitMs: 2_000,
          pollIntervalMs: 10,
          requestTimeoutMs: 250,
          verifyListPageSize: 10,
          allowAnonymousCard: false,
          kickExecution: () => void runService.drain(50)
        }
      )
    );
    await fiber;
    try {
      await cordis.a2aProtocol.ready();
      const handler = cordis.a2aProtocol.inbound.handlerFor('echo');
      if (!handler) throw new Error('echo agent not published');
      const context = new ServerCallContext({
        state: new Map<string, unknown>([[A2A_PRINCIPAL_STATE_KEY, PRINCIPAL]])
      });
      const result = await handler.sendMessage(
        {
          tenant: '',
          message: {
            messageId: 'm-plugin-1',
            contextId: '',
            taskId: '',
            role: Role.ROLE_USER,
            parts: [
              {
                content: { $case: 'text' as const, value: 'plugin forwarding probe' },
                metadata: undefined,
                filename: '',
                mediaType: ''
              }
            ],
            metadata: {},
            extensions: [],
            referenceTaskIds: []
          },
          metadata: {},
          configuration: {
            acceptedOutputModes: ['text/plain'],
            taskPushNotificationConfig: undefined,
            returnImmediately: false
          }
        } as SendMessageRequest,
        context
      );
      expect(result).toBeTruthy();
      expect(spy.calls).toHaveLength(1);
      expect(routed).toHaveLength(1);
    } finally {
      await fiber.dispose();
    }
  });
});
