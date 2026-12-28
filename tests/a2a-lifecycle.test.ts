import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentCard, Role, TaskState } from '@a2a-js/sdk';
import type { Task } from '@a2a-js/sdk';
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client';

import {
  AgentAuthoringService,
  AgentLifecycleService,
  InMemoryAgentPlatformStore,
  type AgentPlatformStore
} from '@keeco/agent-platform';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import {
  A2AInboundService,
  A2A_DEPTH_METADATA_KEY,
  InMemoryA2APeerApprovalStore,
  InMemoryA2AProtocolStore,
  createA2AHttpHandler,
  sessionExecutionPrincipalOf,
  type A2AAuthorizationPort,
  type A2AInboundBudgets,
  type A2ATransportPrincipal
} from '@keeco/protocol-a2a';
import { deploymentA2AAuthorization, installedAgentCardSource } from '../apps/api/src/a2a.js';

/**
 * T7 A2A & personal-use lifecycle contract, three layers:
 *
 *  1. lifecycle domain — audience separation (personal vs store releases of
 *     the same revision), activation idempotency, and the runtime A2A
 *     deactivation switch, over the in-memory platform store;
 *  2. discovery / invocation / result-reading permissions — the real
 *     installedAgentCardSource and deploymentA2AAuthorization ports from
 *     apps/api/src/a2a.ts, driven directly (authorize() for user principals
 *     never touches identity/peer approvals, so no identity store is needed);
 *  3. inbound budgets — rate limit, recursion depth, and the sealed run
 *     budget, over the same REAL local HTTP bridge as a2a-protocol.test.ts
 *     (official @a2a-js/sdk client → node:http → A2AInboundService → REAL
 *     AgentRunService + InMemoryRunStore; deterministic model doubles only).
 */

// ---------------------------------------------------------------------------
// Layer 1+2 fixture: an admitted, personal-use-activated agent
// ---------------------------------------------------------------------------

const SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'support-bot', name: 'Support Bot' },
  instructions: { system: 'You help users.' },
  graph: { nodes: [], controlEdges: [] },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] },
  protocolPolicy: { a2a: true }
};

const EVIDENCE = `sha256:${'e'.repeat(64)}`;
const WAIVERS = `sha256:${'0'.repeat(64)}`;
const DECISION = {
  evidenceSetDigest: EVIDENCE,
  waiverSetDigest: WAIVERS,
  policyRevision: 'policy/2026-09',
  attestationKeyId: 'key-2026-09',
  attestation: 'ATTESTED-BY-OPERATOR',
  actor: 'approver-1'
};

interface PlatformHarness {
  authoring: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  store: AgentPlatformStore;
}

async function makePlatform(): Promise<PlatformHarness> {
  const store = new InMemoryAgentPlatformStore();
  return {
    authoring: new AgentAuthoringService(store),
    lifecycle: new AgentLifecycleService(store),
    store
  };
}

/** Creates the agent, an approved candidate, and the admission-minted revision. */
async function approvedRevision(h: PlatformHarness, tenantId = 't1') {
  const { agent } = await h.authoring.createAgent({
    tenantId,
    name: 'Support Bot',
    actor: ALICE.id,
    spec: SPEC
  });
  const { candidate } = await h.lifecycle.createCandidate({
    tenantId,
    agentId: agent.id,
    requiredSuites: ['suite-smoke'],
    actor: ALICE.id
  });
  const { revision } = await recordApprovalFixture(h.store, h.lifecycle, {
    tenantId,
    candidateId: candidate.id,
    outcome: 'approved',
    ...DECISION
  });
  if (!revision) throw new Error('approval must mint a revision');
  return { agent, candidate, revision };
}

/**
 * A second admitted revision (the "update my formal configuration" case).
 * The draft must CHANGE first — candidates deduplicate on the canonical spec
 * digest, so an unchanged draft would replay the same revision.
 */
async function approvedRevisionTwo(h: PlatformHarness, agentId: string, tenantId = 't1') {
  const draft = await h.authoring.getDraft(tenantId, agentId);
  await h.authoring.updateDraft({
    tenantId,
    agentId,
    expectedVersion: draft.version,
    spec: {
      ...SPEC,
      metadata: { ...SPEC.metadata, name: 'Support Bot v2' }
    },
    actor: ALICE.id
  });
  const { candidate } = await h.lifecycle.createCandidate({
    tenantId,
    agentId,
    requiredSuites: ['suite-smoke'],
    actor: ALICE.id
  });
  const { revision } = await recordApprovalFixture(h.store, h.lifecycle, {
    tenantId,
    candidateId: candidate.id,
    outcome: 'approved',
    ...DECISION
  });
  if (!revision) throw new Error('approval must mint a revision');
  return revision;
}

const ALICE: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 't1',
  workspaceId: 'ws-1',
  authenticatedBy: 'http-session'
};
const BOB_SAME_SCOPE: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-bob',
  tenantId: 't1',
  workspaceId: 'ws-1',
  authenticatedBy: 'http-session'
};

/**
 * authorize() for user principals never resolves sessions or peer approvals,
 * so a never-called identity stub satisfies the dependency shape honestly.
 */
const IDENTITY_STUB = { resolveSession: async () => null };

function makeDeployment(h: PlatformHarness) {
  const scope = { tenantId: 't1', workspaceId: 'ws-1' };
  const authorization: A2AAuthorizationPort = deploymentA2AAuthorization({
    identity: IDENTITY_STUB,
    peerApprovals: new InMemoryA2APeerApprovalStore(),
    lifecycle: h.lifecycle,
    scope,
    cookieName: 'keeco-session',
    trustedOrigins: []
  });
  const cardSource = installedAgentCardSource({ lifecycle: h.lifecycle, scope });
  return { scope, authorization, cardSource };
}

describe('T7 lifecycle: audience separation and personal-use activation', () => {
  it('keeps personal and store releases of the SAME revision as two independent rows', async () => {
    const h = await makePlatform();
    const { agent, revision } = await approvedRevision(h);

    const storeRelease = await h.lifecycle.publishRelease({
      tenantId: 't1',
      agentId: agent.id,
      revisionId: revision.id,
      channel: 'stable',
      releaseNotes: 'store listing',
      actor: 'publisher-1'
    });
    expect(storeRelease.release.audience).toBe('store');

    const { release: personalRelease, replayed } = await h.lifecycle.activateForPersonalUse({
      tenantId: 't1',
      agentId: agent.id,
      revisionId: revision.id,
      actor: ALICE.id
    });
    expect(replayed).toBe(false);
    expect(personalRelease.id).not.toBe(storeRelease.release.id);
    expect(personalRelease.audience).toBe('personal');
    expect(personalRelease.channel).toBe('stable');

    const releases = await h.lifecycle.listReleases('t1', agent.id);
    expect(releases.filter((r) => r.revisionId === revision.id)).toHaveLength(2);

    // Revoking the STORE listing never touches the caller's private pin: the
    // installation keeps resolving through the personal release.
    await h.lifecycle.revokeRelease({
      tenantId: 't1',
      releaseId: storeRelease.release.id,
      reasonCode: 'removed-from-store',
      actor: 'publisher-1'
    });
    const resolved = await h.lifecycle.resolveInstalledConfig({
      allowGraph: true,
      tenantId: 't1',
      agentId: agent.id
    });
    expect(resolved.release.id).toBe(personalRelease.id);
    expect(resolved.canonicalSpec.metadata.name).toBe('Support Bot');
  });

  it('refuses personal activation by another user before publishing or installing', async () => {
    const h = await makePlatform();
    const { agent, revision } = await approvedRevision(h);

    await expect(
      h.lifecycle.activateForPersonalUse({
        tenantId: 't1',
        agentId: agent.id,
        revisionId: revision.id,
        actor: BOB_SAME_SCOPE.id
      })
    ).rejects.toMatchObject({ code: 'agent_admission_forbidden' });
    expect(await h.lifecycle.listReleases('t1', agent.id)).toEqual([]);
    expect(await h.lifecycle.listInstallations('t1')).toEqual([]);
  });

  it('replays activation of the SAME revision without burning an installation version', async () => {
    const h = await makePlatform();
    const { agent, revision } = await approvedRevision(h);

    const first = await h.lifecycle.activateForPersonalUse({
      tenantId: 't1',
      agentId: agent.id,
      revisionId: revision.id,
      actor: ALICE.id
    });
    expect(first.replayed).toBe(false);
    expect(first.installation.version).toBe(1);

    const retry = await h.lifecycle.activateForPersonalUse({
      tenantId: 't1',
      agentId: agent.id,
      revisionId: revision.id,
      actor: ALICE.id
    });
    expect(retry.replayed).toBe(true);
    expect(retry.release.id).toBe(first.release.id);
    expect(retry.installation.version).toBe(1); // no CAS move against itself

    // A NEW revision moves the pin: new submissions use the new formal
    // configuration while the release history stays immutable.
    const revisionTwo = await approvedRevisionTwo(h, agent.id);
    const updated = await h.lifecycle.activateForPersonalUse({
      tenantId: 't1',
      agentId: agent.id,
      revisionId: revisionTwo.id,
      actor: ALICE.id
    });
    expect(updated.replayed).toBe(false);
    expect(updated.release.id).not.toBe(first.release.id);
    expect(updated.installation.version).toBe(2);
    const resolved = await h.lifecycle.resolveInstalledConfig({
      allowGraph: true,
      tenantId: 't1',
      agentId: agent.id
    });
    expect(resolved.release.id).toBe(updated.release.id);
  });

  it('deactivates A2A exposure idempotently and fails closed for unknown agents', async () => {
    const h = await makePlatform();
    const { agent } = await approvedRevision(h);
    expect(await h.lifecycle.isA2ADisabled('t1', agent.id)).toBe(false);

    const off = await h.lifecycle.setA2ADisabled({
      tenantId: 't1',
      agentId: agent.id,
      disabled: true,
      actor: ALICE.id
    });
    expect(off.a2aDisabled).toBe(true);
    expect(off.version).toBe(agent.version + 1);

    // Re-asserting the current state returns the row unchanged — polling
    // clients cannot burn CAS versions.
    const again = await h.lifecycle.setA2ADisabled({
      tenantId: 't1',
      agentId: agent.id,
      disabled: true,
      actor: ALICE.id
    });
    expect(again.version).toBe(off.version);

    // Unknown agent: fail closed (treated as disabled), never visible.
    expect(await h.lifecycle.isA2ADisabled('t1', 'agent-does-not-exist')).toBe(true);
  });
});

describe('T7 permissions: discovery, invocation, and result reading', () => {
  it('lists a live installed agent, then drops it from discovery on deactivation', async () => {
    const h = await makePlatform();
    const { agent, revision } = await approvedRevision(h);
    const { cardSource } = makeDeployment(h);

    expect(await cardSource.listPublishedAgents(ALICE)).toHaveLength(0); // not installed yet

    await h.lifecycle.activateForPersonalUse({
      tenantId: 't1',
      agentId: agent.id,
      revisionId: revision.id,
      actor: ALICE.id
    });
    const listed = await cardSource.listPublishedAgents(ALICE);
    expect(listed.map((a) => a.agentKey)).toEqual([agent.id]);
    expect(listed[0]?.name).toBe('Support Bot');

    await h.lifecycle.setA2ADisabled({
      tenantId: 't1',
      agentId: agent.id,
      disabled: true,
      actor: ALICE.id
    });
    expect(await cardSource.listPublishedAgents(ALICE)).toHaveLength(0); // next listing hides it

    await h.lifecycle.setA2ADisabled({
      tenantId: 't1',
      agentId: agent.id,
      disabled: false,
      actor: ALICE.id
    });
    expect(await cardSource.listPublishedAgents(ALICE)).toHaveLength(1); // re-enable restores
  });

  it('refuses new read-card and submit calls once deactivated, but result reading keeps working', async () => {
    const h = await makePlatform();
    const { agent, revision } = await approvedRevision(h);
    await h.lifecycle.activateForPersonalUse({
      tenantId: 't1',
      agentId: agent.id,
      revisionId: revision.id,
      actor: ALICE.id
    });
    const { authorization } = makeDeployment(h);

    expect(await authorization.authorize(ALICE, { kind: 'read-card', agentKey: agent.id })).toEqual(
      { allowed: true }
    );
    expect(await authorization.authorize(ALICE, { kind: 'submit', agentKey: agent.id })).toEqual({
      allowed: true
    });

    await h.lifecycle.setA2ADisabled({
      tenantId: 't1',
      agentId: agent.id,
      disabled: true,
      actor: ALICE.id
    });

    // The deactivation refusal is distinct from "spec never enabled A2A".
    const card = await authorization.authorize(ALICE, { kind: 'read-card', agentKey: agent.id });
    expect(card).toMatchObject({ allowed: false, code: 'agent-a2a-disabled' });
    if (!card.allowed) expect(card.message).toBe('该智能体的 A2A 对外能力已停用。');

    const submit = await authorization.authorize(ALICE, { kind: 'submit', agentKey: agent.id });
    expect(submit).toMatchObject({ allowed: false, code: 'agent-a2a-disabled' });

    // Result reading is NOT blocked by deactivation — in-flight tasks keep
    // their sealed bindings and their owners keep reading them.
    const ownerRead = await authorization.authorize(ALICE, {
      kind: 'read-task',
      agentKey: agent.id,
      owner: { kind: 'user', id: 'user-alice', tenantId: 't1', workspaceId: 'ws-1' }
    });
    expect(ownerRead).toEqual({ allowed: true });

    // Task buckets are per FULL subject: another user in the same scope is
    // refused regardless of the agent's A2A state.
    const strangerRead = await authorization.authorize(BOB_SAME_SCOPE, {
      kind: 'read-task',
      agentKey: agent.id,
      owner: { kind: 'user', id: 'user-alice', tenantId: 't1', workspaceId: 'ws-1' }
    });
    expect(strangerRead).toMatchObject({ allowed: false, code: 'not-task-owner' });
  });

  it('never resolves execution through the draft: a saved draft change leaves the pin sealed', async () => {
    const h = await makePlatform();
    const { agent, revision } = await approvedRevision(h);
    await h.lifecycle.activateForPersonalUse({
      tenantId: 't1',
      agentId: agent.id,
      revisionId: revision.id,
      actor: ALICE.id
    });

    // The author keeps editing and SAVES a new draft after activation.
    const draft = await h.authoring.getDraft('t1', agent.id);
    await h.authoring.updateDraft({
      tenantId: 't1',
      agentId: agent.id,
      expectedVersion: draft.version,
      spec: {
        ...SPEC,
        metadata: { ...SPEC.metadata, name: 'Draft Renamed' }
      },
      actor: ALICE.id
    });

    // Ordinary calls keep using the installed configuration, never the draft.
    const resolved = await h.lifecycle.resolveInstalledConfig({
      allowGraph: true,
      tenantId: 't1',
      agentId: agent.id
    });
    expect(resolved.canonicalSpec.metadata.name).toBe('Support Bot');
  });
});

// ---------------------------------------------------------------------------
// Layer 3: inbound budgets over the REAL local HTTP bridge
// ---------------------------------------------------------------------------

const ECHO_AGENT = {
  agentKey: 'echo',
  name: 'Echo Agent',
  description: 'Deterministic echo agent for A2A verification',
  version: '1.0.0',
  skills: [{ id: 'echo', name: 'Echo', description: 'Echoes the prompt', tags: ['test'] }],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  tools: ['test.echo'],
  agent: null
};

const BUDGETS: A2AInboundBudgets = {
  maxSubmissionsPerWindow: 2,
  windowMs: 60_000,
  maxDepth: 1,
  runBudget: { maxCalls: 64, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 }
};

interface BudgetsHarness {
  readonly base: string;
  readonly runStore: InMemoryRunStore;
  readonly protocolStore: InMemoryA2AProtocolStore;
  close(): Promise<void>;
}

async function startBudgetsHarness(): Promise<BudgetsHarness> {
  let bridge:
    | ((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void)
    | null = null;
  const server: Server = createServer((req, res) => {
    if (bridge) bridge(req, res);
    else {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":null,"error":{"code":-32053,"message":"starting"}}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/a2a`;

  const runStore = new InMemoryRunStore();
  const model = new ScriptedModelAdapter([{ content: 'a2a-echo-reply', toolCalls: [] }]);
  const runService = new AgentRunService({
    store: runStore,
    targets: [new LocalTrustedTarget(model, builtinTestCapabilities())],
    authority: 'a2a-lifecycle-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w1',
    leaseTtlMs: 60_000
  });
  const protocolStore = new InMemoryA2AProtocolStore();
  const authorization: A2AAuthorizationPort = {
    async authenticate({ headers }) {
      const raw = headers['authorization'];
      const header = Array.isArray(raw) ? raw[0] : raw;
      if (!header?.startsWith('Bearer ')) return null;
      const token = header.slice('Bearer '.length);
      if (token === 'alice')
        return {
          kind: 'user',
          id: 'user-alice',
          tenantId: 'tenant-a',
          workspaceId: 'ws-1',
          authenticatedBy: 'http-session'
        };
      if (token === 'bob')
        return {
          kind: 'user',
          id: 'user-bob',
          tenantId: 'tenant-a',
          workspaceId: 'ws-1',
          authenticatedBy: 'http-session'
        };
      return null;
    },
    async authorize(principal, operation) {
      if (
        'owner' in operation &&
        (operation.owner.kind !== principal.kind ||
          operation.owner.id !== principal.id ||
          operation.owner.tenantId !== principal.tenantId ||
          operation.owner.workspaceId !== principal.workspaceId)
      ) {
        return {
          allowed: false,
          code: 'not-task-owner',
          message: 'task belongs to another subject'
        };
      }
      return { allowed: true };
    },
    executionPrincipalOf: sessionExecutionPrincipalOf
  };
  const inbound = new A2AInboundService({
    agents: {
      async listPublishedAgents() {
        return [{ ...ECHO_AGENT }];
      }
    },
    authorization,
    runService,
    runStore,
    protocolStore,
    config: {
      baseUrl: base,
      blockingWaitMs: 5_000,
      pollIntervalMs: 10,
      kickExecution: () => void runService.drain(50),
      budgets: BUDGETS
    }
  });
  await inbound.start();
  bridge = createA2AHttpHandler({ inbound, authorization });

  return {
    base,
    runStore,
    protocolStore,
    async close() {
      await inbound.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

async function officialClient(base: string, agentKey: string, token: string) {
  const cardRes = await fetch(`${base}/${agentKey}/card.json`, {
    headers: { authorization: `Bearer ${token}` }
  });
  expect(cardRes.status).toBe(200);
  const card = AgentCard.fromJSON(await cardRes.json());
  const factory = new ClientFactory({ transports: [new JsonRpcTransportFactory()] });
  const client = await factory.createFromAgentCard(card);
  return { client, serviceParameters: { authorization: `Bearer ${token}` } };
}

function sendParams(messageId: string, text: string, metadata: Record<string, unknown> = {}) {
  return {
    tenant: '',
    message: {
      messageId,
      contextId: '',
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
      metadata,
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
}

function envelopeCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'envelopeCode' in error) {
    const value = (error as Record<string, unknown>)['envelopeCode'];
    return typeof value === 'number' ? value : undefined;
  }
  return undefined;
}

describe('T7 inbound budgets: rate limit, recursion depth, sealed run budget', () => {
  it('refuses submissions past the per-window cap while replays and other peers pass', async () => {
    const harness = await startBudgetsHarness();
    try {
      const alice = await officialClient(harness.base, 'echo', 'alice');
      const first = (await alice.client.sendMessage(sendParams('rate-1', 'one'), {
        serviceParameters: alice.serviceParameters
      })) as Task;
      const second = (await alice.client.sendMessage(sendParams('rate-2', 'two'), {
        serviceParameters: alice.serviceParameters
      })) as Task;
      expect(first.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(second.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

      // The N+1th NEW submission is refused (-32054) and stays counted: the
      // next new one is refused too, until the window slides.
      const over = await alice.client
        .sendMessage(sendParams('rate-3', 'three'), { serviceParameters: alice.serviceParameters })
        .catch((error: unknown) => error);
      expect(envelopeCode(over)).toBe(-32054);
      const stillOver = await alice.client
        .sendMessage(sendParams('rate-4', 'four'), { serviceParameters: alice.serviceParameters })
        .catch((error: unknown) => error);
      expect(envelopeCode(stillOver)).toBe(-32054);

      // A replay of an ACCEPTED intent hits the bound fast path BEFORE the
      // rate check: it must still succeed and return the same task.
      const replay = (await alice.client.sendMessage(sendParams('rate-1', 'one'), {
        serviceParameters: alice.serviceParameters
      })) as Task;
      expect(replay.id).toBe(first.id);

      // The budget is per peer: bob's submissions are unaffected.
      const bob = await officialClient(harness.base, 'echo', 'bob');
      const bobTask = (await bob.client.sendMessage(sendParams('rate-bob-1', 'bob says'), {
        serviceParameters: bob.serviceParameters
      })) as Task;
      expect(bobTask.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

      // The refusal is visible in the protocol ledger, not just the wire.
      const intents = await harness.protocolStore.listInboundIntents({
        peerKey: 'tenant-a/ws-1/user/user-alice',
        limit: 100
      });
      expect(intents.find((i) => i.messageId === 'rate-3')?.state).toBe('refused');
      expect(intents.find((i) => i.messageId === 'rate-1')?.state).toBe('submitted');
    } finally {
      await harness.close();
    }
  }, 15_000);

  it('refuses over-deep recursion before any intent is recorded; malformed stamps are invalid params', async () => {
    const harness = await startBudgetsHarness();
    try {
      const alice = await officialClient(harness.base, 'echo', 'alice');

      // maxDepth 1: a depth-2 stamp (a relayed agent-to-agent hop) is refused
      // with -32055 BEFORE the intent exists — no ledger write, no run.
      const deep = await alice.client
        .sendMessage(sendParams('depth-1', 'relayed', { [A2A_DEPTH_METADATA_KEY]: 2 }), {
          serviceParameters: alice.serviceParameters
        })
        .catch((error: unknown) => error);
      expect(envelopeCode(deep)).toBe(-32055);

      // A present but non-integer stamp is malformed (-32602), never coerced.
      const malformed = await alice.client
        .sendMessage(
          sendParams('depth-2', 'malformed stamp', { [A2A_DEPTH_METADATA_KEY]: 'two' }),
          {
            serviceParameters: alice.serviceParameters
          }
        )
        .catch((error: unknown) => error);
      expect(envelopeCode(malformed)).toBe(-32602);

      // No depth stamp (a foreign peer) passes — and depth-1 is within budget.
      const direct = (await alice.client.sendMessage(sendParams('depth-3', 'direct'), {
        serviceParameters: alice.serviceParameters
      })) as Task;
      expect(direct.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      const relayedInBudget = (await alice.client.sendMessage(
        sendParams('depth-4', 'one hop', { [A2A_DEPTH_METADATA_KEY]: 1 }),
        { serviceParameters: alice.serviceParameters }
      )) as Task;
      expect(relayedInBudget.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

      const intents = await harness.protocolStore.listInboundIntents({
        peerKey: 'tenant-a/ws-1/user/user-alice',
        limit: 100
      });
      expect(intents.find((i) => i.messageId === 'depth-1')).toBeUndefined();
      expect(intents.find((i) => i.messageId === 'depth-2')).toBeUndefined();
      expect(intents.find((i) => i.messageId === 'depth-4')?.state).toBe('submitted');
    } finally {
      await harness.close();
    }
  }, 15_000);

  it('seals the configured run budget into the created run', async () => {
    const harness = await startBudgetsHarness();
    try {
      const alice = await officialClient(harness.base, 'echo', 'alice');
      const task = (await alice.client.sendMessage(sendParams('budget-1', 'sealed budget'), {
        serviceParameters: alice.serviceParameters
      })) as Task;
      expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

      const intents = await harness.protocolStore.listInboundIntents({
        peerKey: 'tenant-a/ws-1/user/user-alice',
        limit: 100
      });
      const intent = intents.find((i) => i.messageId === 'budget-1');
      expect(intent?.runId).toBeTruthy();
      const run = await harness.runStore.getRun(intent?.runId ?? '');
      expect(run?.budget).toEqual(BUDGETS.runBudget);
    } finally {
      await harness.close();
    }
  }, 15_000);
});
