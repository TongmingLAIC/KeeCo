import { randomBytes } from 'node:crypto';
import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  AgentRunService,
  EchoModelAdapter,
  LocalTrustedTarget,
  PgRunStore,
  builtinTestCapabilities,
  type RunStore
} from '@keeco/agent-runtime';
import {
  CollaborationService,
  PgCollaborationStore
} from './helpers/retired-collaboration/index.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  type AgentPlatformStore,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { publishedAgentResolverOf } from './helpers/collaboration-agents.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * O04 end-to-end evidence on the real database: two distinctly published
 * agents bind their DISTINCT release configurations through the production
 * resolver (publishedAgentResolverOf — the same admission chain the app wires
 * into CollaborationService) and complete execution; cross-tenant and revoked
 * publications are refused. PostgreSQL only — the acceptance is explicitly
 * about the real publish/resolve/execute chain, not fixtures.
 */

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const SCOPE = { tenantId: 'tenant-a', workspaceId: 'ws-1' };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const DECISION = {
  evidenceSetDigest: `sha256:${'e'.repeat(64)}`,
  waiverSetDigest: `sha256:${'0'.repeat(64)}`,
  policyRevision: 'policy/2026-09',
  attestationKeyId: 'key-2026-09',
  attestation: 'ATTESTED-BY-OPERATOR',
  actor: 'approver-1'
};

function specFor(key: string, system: string) {
  return {
    apiVersion: 'agent.tlaic.io/v1alpha1',
    kind: 'Agent',
    metadata: { key, name: key },
    instructions: { system },
    // The runtime refuses declared graph semantics it does not implement
    // (agent_graph_unsupported) — executable specs keep the graph empty.
    graph: { nodes: [], controlEdges: [] },
    triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
  };
}

interface Platform {
  authoring: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  store: AgentPlatformStore;
}

async function publishAgent(platform: Platform, tenantId: string, key: string, system: string) {
  const { agent } = await platform.authoring.createAgent({
    tenantId,
    name: key,
    actor: 'author-1',
    spec: specFor(key, system)
  });
  const { candidate } = await platform.lifecycle.createCandidate({
    tenantId,
    agentId: agent.id,
    requiredSuites: ['suite-smoke'],
    actor: 'author-1'
  });
  const { revision } = await recordApprovalFixture(platform.store, platform.lifecycle, {
    tenantId,
    candidateId: candidate.id,
    outcome: 'approved',
    ...DECISION
  });
  if (!revision) throw new Error('approval must mint a revision');
  const { release } = await platform.lifecycle.publishRelease({
    tenantId,
    agentId: agent.id,
    revisionId: revision.id,
    channel: 'stable',
    releaseNotes: 'e2e',
    actor: 'publisher-1'
  });
  const installation = await platform.lifecycle.install({
    tenantId,
    agentId: agent.id,
    releaseId: release.id,
    actor: 'operator-1'
  });
  return { agent, revision, release, installation };
}

interface Stack {
  pool: Pool;
  platform: Platform;
  collab: CollaborationService;
  runs: AgentRunService;
  runStore: RunStore;
}

async function makeStack(): Promise<Stack> {
  const fileConfig = await loadConfig(databaseConfig);
  if (!fileConfig.database) throw new Error('Integration database is not configured');
  const schema = `published_execution_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...fileConfig.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  // Only the retired collaboration writer uses its historical schema.
  const legacySchema = schema + '_legacy';
  const legacyPool = createPool({ ...fileConfig.database, schema: legacySchema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(legacyPool, legacySchema);
    } finally {
      await legacyPool.end();
    }
  });
  await migrate(legacyPool, resolve('migrations'), legacySchema, { throughVersion: '0202' });
  const platformStore = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const platform: Platform = {
    authoring: new AgentAuthoringService(platformStore),
    lifecycle: new AgentLifecycleService(platformStore),
    store: platformStore
  };
  let idSeq = 0;
  const makeId = (prefix: string) => `${prefix}_o4${(idSeq++).toString(36).padStart(6, '0')}`;
  const runStore = new PgRunStore(pool);
  const runs = new AgentRunService({
    store: runStore,
    targets: [new LocalTrustedTarget(new EchoModelAdapter(), builtinTestCapabilities())],
    authority: 'o04-e2e',
    scope: SCOPE,
    workerId: 'w1',
    leaseTtlMs: 60_000,
    now: () => new Date(),
    makeId
  });
  const collab = new CollaborationService({
    store: new PgCollaborationStore(legacyPool, { pollIntervalMs: 25 }),
    runs,
    runLedger: runStore,
    scope: SCOPE,
    now: () => new Date(),
    makeId,
    publishedAgents: publishedAgentResolverOf(platform.lifecycle)
  });
  return { pool, platform, collab, runs, runStore };
}

describePg('O04 published-config execution resolution (PostgreSQL end-to-end)', () => {
  it('binds two distinct published agents to their distinct configurations and completes execution', async () => {
    const stack = await makeStack();
    const alpha = await publishAgent(
      stack.platform,
      SCOPE.tenantId,
      'alpha-researcher',
      'You are ALPHA. Answer with dry facts only.'
    );
    const beta = await publishAgent(
      stack.platform,
      SCOPE.tenantId,
      'beta-writer',
      'You are BETA. Answer with flowery prose.'
    );
    const collaboration = await stack.collab.createCollaboration({
      kind: 'group',
      purpose: 'general',
      title: 'o04 e2e',
      ownerId: 'user-1'
    });

    const submitted = await stack.collab.submitRun({
      collaborationId: collaboration.id,
      requestKey: 'o04-fanout-1',
      prompt: 'compare notes',
      agents: [alpha.agent.id, beta.agent.id]
    });
    if (submitted.outcome !== 'created')
      throw new Error(`expected created, got ${submitted.outcome}`);

    // The durable branch facts prove each agent bound ITS OWN publication:
    // distinct installations, releases, revisions, digests and instructions.
    const branches = submitted.run.branches!;
    expect(branches).toHaveLength(2);
    const byAgent = new Map(branches.map((branch) => [branch.agentId, branch]));
    const alphaBranch = byAgent.get(alpha.agent.id)!;
    const betaBranch = byAgent.get(beta.agent.id)!;
    expect(alphaBranch.binding).toMatchObject({
      installationId: alpha.installation.id,
      releaseId: alpha.release.id,
      revisionId: alpha.revision.id,
      revisionDigest: alpha.revision.revisionDigest
    });
    expect(betaBranch.binding).toMatchObject({
      installationId: beta.installation.id,
      releaseId: beta.release.id,
      revisionId: beta.revision.id,
      revisionDigest: beta.revision.revisionDigest
    });
    expect(alphaBranch.binding!.installationId).not.toBe(betaBranch.binding!.installationId);
    expect(alphaBranch.binding!.revisionDigest).not.toBe(betaBranch.binding!.revisionDigest);
    expect(alphaBranch.prompt).toContain('You are ALPHA.');
    expect(alphaBranch.prompt).toContain('compare notes');
    expect(betaBranch.prompt).toContain('You are BETA.');
    expect(alphaBranch.prompt).not.toBe(betaBranch.prompt);

    // Execute for real through the PG ledger: both branches settle.
    await stack.runs.dispatchAll();
    const settled = await stack.collab.reconcile(submitted.run.id);
    expect(settled?.status).toBe('succeeded');
    const done = await stack.collab.getOuterRun(submitted.run.id);
    const finalBranches = done!.branches!;
    expect(finalBranches.every((branch) => branch.status === 'succeeded')).toBe(true);
    expect(finalBranches.every((branch) => branch.innerRunId !== null)).toBe(true);
    // Distinct inner runs — each branch ran its own pinned submission.
    expect(finalBranches[0]!.innerRunId).not.toBe(finalBranches[1]!.innerRunId);
  });

  it('refuses an agent published in another tenant (cross-scope)', async () => {
    const stack = await makeStack();
    const local = await publishAgent(stack.platform, SCOPE.tenantId, 'local-agent', 'LOCAL.');
    const foreign = await publishAgent(stack.platform, 'tenant-b', 'foreign-agent', 'FOREIGN.');
    const foreignRow = await stack.platform.store.getInstallation('tenant-b', foreign.agent.id);
    expect(foreignRow).not.toBeNull();

    const collaboration = await stack.collab.createCollaboration({
      kind: 'group',
      purpose: 'general',
      title: 'o04 cross-scope',
      ownerId: 'user-1'
    });
    const refused = await stack.collab.submitRun({
      collaborationId: collaboration.id,
      requestKey: 'o04-cross-1',
      prompt: 'mix tenants',
      agents: [local.agent.id, foreign.agent.id]
    });
    expect(refused.outcome).toBe('rejected-agents');

    // The foreign agent is invisible from tenant-a even though its id is known.
    const resolved = await publishedAgentResolverOf(stack.platform.lifecycle).resolve({
      agentId: foreign.agent.id,
      collaborationId: collaboration.id,
      scope: SCOPE,
      outerPrompt: 'probe'
    });
    expect(resolved).toBeNull();
  });

  it('refuses revoked and uninstalled publications at submission', async () => {
    const stack = await makeStack();
    const good = await publishAgent(stack.platform, SCOPE.tenantId, 'good-agent', 'GOOD.');
    const doomed = await publishAgent(stack.platform, SCOPE.tenantId, 'doomed-agent', 'DOOMED.');
    const collaboration = await stack.collab.createCollaboration({
      kind: 'group',
      purpose: 'general',
      title: 'o04 revocation',
      ownerId: 'user-1'
    });

    await stack.platform.lifecycle.revokeRelease({
      tenantId: SCOPE.tenantId,
      releaseId: doomed.release.id,
      reasonCode: 'compromised-revision',
      actor: 'operator-1'
    });
    const afterRevoke = await stack.collab.submitRun({
      collaborationId: collaboration.id,
      requestKey: 'o04-revoke-1',
      prompt: 'revoked partner',
      agents: [good.agent.id, doomed.agent.id]
    });
    expect(afterRevoke.outcome).toBe('rejected-agents');

    await stack.platform.lifecycle.uninstall({
      tenantId: SCOPE.tenantId,
      agentId: good.agent.id,
      actor: 'operator-1'
    });
    const afterUninstall = await stack.collab.submitRun({
      collaborationId: collaboration.id,
      requestKey: 'o04-revoke-2',
      prompt: 'uninstalled partner',
      agents: [good.agent.id, doomed.agent.id]
    });
    expect(afterUninstall.outcome).toBe('rejected-agents');
  });
});
