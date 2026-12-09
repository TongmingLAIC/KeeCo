import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExecutionBinding,
  diffPublicationTools,
  ExecutionPublicationService,
  isBindingIntact,
  modelSemanticDigest,
  SqlExecutionPublicationStore,
  publicationApprovalDigest,
  type BoundTool,
  type ExecutionBinding,
  type ExecutionPublication,
  type ExecutionPublicationStore,
  type RunRecord,
  type SubmissionResolver
} from '@keeco/agent-runtime';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * Execution publications (Cordis-native plugin revision, 2026-09-24 design):
 * derivation seals the next generation against current authority, chains are
 * append-only, the deriving actor must be the run owner, and the PG store
 * supersedes the prior approved generation in ONE transaction.
 */

const sha = (label: string) => `sha256:${createHash('sha256').update(label).digest('hex')}`;

const MODEL_FACTS = {
  identifier: 'org/test-model.v1',
  modelCatalogId: 'mdl_testcatalog01',
  routeId: 'rte_testroute0001',
  providerId: 'prv_testprovider01',
  routeProtocol: 'openai.chat' as const,
  upstreamModelId: 'upstream-v1',
  providerBaseUrl: 'https://provider.example.test'
};

const AGENT = {
  agentId: 'agt_testagent0001',
  installationId: 'ins_testinstall001',
  installationVersion: 1,
  releaseId: 'rel_testrelease001',
  revisionId: 'rev_testrevision001',
  candidateId: 'cnd_testcandidate01',
  decisionId: 'dec_testdecision001',
  revisionDigest: sha('revision'),
  candidateDigest: sha('candidate'),
  behaviorDigest: sha('behavior'),
  compilerVersion: 'execution-binding-compiler/v1'
};

const pluginTool = (
  installationId: string,
  key: string,
  version: string,
  ops: string[]
): BoundTool => ({
  capability: `plugin.${key}`,
  capabilityVersion: '1.0.0',
  plugin: {
    installationId,
    installationControlVersion: 1,
    packageKey: key,
    packageVersion: version,
    packageDigest: sha(`${key}@${version}`)
  },
  operations: ops
});

const fakeBinding = (tenantId: string, userId: string, tools: BoundTool[]): ExecutionBinding =>
  buildExecutionBinding({
    compilerVersion: 'execution-binding-compiler/v1',
    principal: {
      tenantId,
      workspaceId: 'default',
      subject: { kind: 'user', id: userId },
      source: 'http-session',
      delegatedBy: null
    },
    agent: AGENT,
    model: { ...MODEL_FACTS, semanticDigest: modelSemanticDigest(MODEL_FACTS) },
    tools,
    skills: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
  });

const runOf = (binding: ExecutionBinding | null): RunRecord => ({
  id: 'run_testrun00000001',
  tenantId: 'tenant-a',
  workspaceId: 'default',
  idempotencyKey: 'idem-test-00000001',
  idempotencyDigest: 'idem-digest',
  binding,
  authority: 'test',
  status: 'running',
  input: {
    prompt: 'hello',
    tools: [],
    approvalMode: 'on_demand',
    principal: binding?.principal ?? null
  },
  output: null,
  failure: null,
  budget: { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 },
  usage: { callsCreated: 0, attemptsCreated: 0 },
  leaseGeneration: 2,
  barrier: { active: false, reason: null, targetCheckpointId: null },
  driverState: null,
  driverVersion: 0,
  createdAt: new Date('2026-09-24T00:00:00Z'),
  updatedAt: new Date('2026-09-24T00:00:00Z')
});

class MemoryPublicationStore implements ExecutionPublicationStore {
  private readonly rows = new Map<string, ExecutionPublication>();
  async createApproved(publication: ExecutionPublication): Promise<void> {
    for (const row of [...this.rows.values()]) {
      if (
        row.tenantId === publication.tenantId &&
        row.agentId === publication.agentId &&
        row.installationId === publication.installationId &&
        row.status === 'approved' &&
        row.publicationId !== publication.publicationId
      )
        this.rows.set(row.publicationId, { ...row, status: 'superseded' });
    }
    this.rows.set(publication.publicationId, publication);
  }
  async get(tenantId: string, publicationId: string): Promise<ExecutionPublication | null> {
    const row = this.rows.get(publicationId);
    return row && row.tenantId === tenantId ? row : null;
  }
  async latestApproved(
    tenantId: string,
    agentId: string,
    installationId: string
  ): Promise<ExecutionPublication | null> {
    return (
      [...this.rows.values()]
        .filter(
          (row) =>
            row.tenantId === tenantId &&
            row.agentId === agentId &&
            row.installationId === installationId &&
            row.status === 'approved'
        )
        .sort((a, b) => b.generation - a.generation)[0] ?? null
    );
  }
}

const resolverOf = (tools: BoundTool[], tenantId: string, userId: string): SubmissionResolver => ({
  resolveForSubmission: async ({ existing }) => {
    if (existing)
      return isBindingIntact(existing)
        ? { ok: true, binding: existing }
        : { ok: false, reason: 'binding_digest_drift', message: 'inherited binding drifted' };
    return { ok: true, binding: fakeBinding(tenantId, userId, tools) };
  }
});

describe('execution publications domain', () => {
  it('diffs plugin surfaces: added, removed, modified operations and pins', () => {
    const base = [pluginTool('ins_testinstall001', 'pkg-a', '1.0.0', ['probe'])];
    const same = diffPublicationTools(base, base);
    expect(same.empty).toBe(true);

    const added = diffPublicationTools(base, [
      ...base,
      pluginTool('ins_testinstall002', 'pkg-b', '2.0.0', ['call'])
    ]);
    expect(added.tools).toHaveLength(1);
    expect(added.tools[0]).toMatchObject({ kind: 'added', packageKey: 'pkg-b' });

    const removed = diffPublicationTools(
      [...base, pluginTool('ins_testinstall002', 'pkg-b', '2.0.0', ['call'])],
      base
    );
    expect(removed.tools.some((change) => change.kind === 'removed')).toBe(true);

    const modified = diffPublicationTools(base, [
      pluginTool('ins_testinstall001', 'pkg-a', '1.0.0', ['probe', 'write'])
    ]);
    expect(modified.tools[0]).toMatchObject({
      kind: 'modified',
      addedOperations: ['write']
    });

    const pinMoved = diffPublicationTools(
      [pluginTool('ins_testinstall001', 'pkg-a', '1.0.0', ['probe'])],
      [pluginTool('ins_testinstall001', 'pkg-a', '1.1.0', ['probe'])]
    );
    expect(pinMoved.tools[0]).toMatchObject({ kind: 'modified', packageVersion: '1.1.0' });
  });

  it('approval digest is deterministic and binds generation and closure', () => {
    const facts = {
      tenantId: 'tenant-a',
      workspaceId: 'default',
      subject: { kind: 'user', id: 'owner-user' },
      baseExecutionId: 'exec_1',
      parentPublicationId: null,
      generation: 1,
      closureDigest: sha('closure')
    };
    expect(publicationApprovalDigest(facts)).toBe(publicationApprovalDigest({ ...facts }));
    expect(publicationApprovalDigest(facts)).not.toBe(
      publicationApprovalDigest({ ...facts, generation: 2 })
    );
    expect(publicationApprovalDigest(facts)).not.toBe(
      publicationApprovalDigest({ ...facts, parentPublicationId: 'pub_parent' })
    );
  });

  it('derives generations append-only and supersedes the prior approved row', async () => {
    const store = new MemoryPublicationStore();
    const toolsV1 = [pluginTool('ins_testinstall001', 'pkg-a', '1.0.0', ['probe'])];
    const toolsV2 = [
      pluginTool('ins_testinstall001', 'pkg-a', '1.0.0', ['probe']),
      pluginTool('ins_testinstall002', 'pkg-b', '2.0.0', ['call'])
    ];
    let current = toolsV1;
    const service = new ExecutionPublicationService({
      store,
      resolver: {
        resolveForSubmission: async () => ({
          ok: true,
          binding: fakeBinding('tenant-a', 'owner-user', current)
        })
      }
    });
    const run = runOf(fakeBinding('tenant-a', 'owner-user', toolsV1));

    const first = await service.deriveFromExecution({
      run,
      baseExecutionId: 'exec_1',
      actor: { tenantId: 'tenant-a', userId: 'owner-user' }
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.publication.generation).toBe(1);
    expect(first.publication.parentPublicationId).toBeNull();
    expect(first.publication.status).toBe('approved');
    expect(first.publication.approval?.status).toBe('approved');
    expect(first.publication.approval?.decidedBy).toBe('owner-user');
    expect(first.publication.closureDigest).not.toBe(run.binding!.closureDigest);
    expect(first.changes.empty).toBe(true);

    current = toolsV2;
    const second = await service.deriveFromExecution({
      run,
      baseExecutionId: 'exec_1',
      actor: { tenantId: 'tenant-a', userId: 'owner-user' }
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.publication.generation).toBe(2);
    expect(second.publication.parentPublicationId).toBe(first.publication.publicationId);
    expect(second.changes.tools.some((change) => change.kind === 'added')).toBe(true);
    expect((await store.get('tenant-a', first.publication.publicationId))?.status).toBe(
      'superseded'
    );
    expect(
      (await store.latestApproved('tenant-a', AGENT.agentId, AGENT.installationId))?.publicationId
    ).toBe(second.publication.publicationId);
  });

  it('refuses derivation by non-owners and from runs without a sealed agent binding', async () => {
    const store = new MemoryPublicationStore();
    const service = new ExecutionPublicationService({
      store,
      resolver: resolverOf([], 'tenant-a', 'owner-user')
    });
    const run = runOf(fakeBinding('tenant-a', 'owner-user', []));

    const stranger = await service.deriveFromExecution({
      run,
      baseExecutionId: 'exec_1',
      actor: { tenantId: 'tenant-a', userId: 'someone-else' }
    });
    expect(stranger).toMatchObject({ ok: false, reason: 'forbidden' });

    const unbound = await service.deriveFromExecution({
      run: runOf(null),
      baseExecutionId: 'exec_1',
      actor: { tenantId: 'tenant-a', userId: 'owner-user' }
    });
    expect(unbound).toMatchObject({ ok: false, reason: 'execution_configuration_immutable' });
  });

  it('propagates resolver refusals fail-closed', async () => {
    const service = new ExecutionPublicationService({
      store: new MemoryPublicationStore(),
      resolver: {
        resolveForSubmission: async () => ({
          ok: false,
          reason: 'installation_uninstalled',
          message: 'the installation was revoked'
        })
      }
    });
    const run = runOf(fakeBinding('tenant-a', 'owner-user', []));
    const result = await service.deriveFromExecution({
      run,
      baseExecutionId: 'exec_1',
      actor: { tenantId: 'tenant-a', userId: 'owner-user' }
    });
    expect(result).toMatchObject({ ok: false, reason: 'installation_uninstalled' });
  });

  it('selects the trigger binding: latest approved, pinned reproduce, fail-closed', async () => {
    const store = new MemoryPublicationStore();
    const service = new ExecutionPublicationService({
      store,
      resolver: resolverOf([], 'tenant-a', 'owner-user')
    });
    const run = runOf(fakeBinding('tenant-a', 'owner-user', []));
    const first = await service.deriveFromExecution({
      run,
      baseExecutionId: 'exec_1',
      actor: { tenantId: 'tenant-a', userId: 'owner-user' }
    });
    if (!first.ok) throw new Error('derive failed');

    const latest = await service.resolveForTrigger({
      tenantId: 'tenant-a',
      agentId: AGENT.agentId,
      installationId: AGENT.installationId
    });
    expect(latest).toMatchObject({ ok: true });
    if (latest.ok) expect(latest.publication?.publicationId).toBe(first.publication.publicationId);

    const pinned = await service.resolveForTrigger({
      tenantId: 'tenant-a',
      agentId: AGENT.agentId,
      installationId: AGENT.installationId,
      publicationId: first.publication.publicationId
    });
    expect(pinned.ok).toBe(true);

    const absent = await service.resolveForTrigger({
      tenantId: 'tenant-a',
      agentId: AGENT.agentId,
      installationId: 'ins_other_install1',
      publicationId: first.publication.publicationId
    });
    expect(absent).toMatchObject({ ok: false, code: 'publication_not_found' });

    const unknown = await service.resolveForTrigger({
      tenantId: 'tenant-a',
      agentId: AGENT.agentId,
      installationId: AGENT.installationId,
      publicationId: 'pub_absent_00000001'
    });
    expect(unknown).toMatchObject({ ok: false, code: 'publication_not_found' });
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('execution publications store (PostgreSQL)', () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
  });

  it('creates approved rows and supersedes the prior generation atomically', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = 'execution_publications_' + randomBytes(8).toString('hex');
    const pool: Pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(() => pool.end());
    cleanup.push(() => pool.query('DROP SCHEMA "' + schema + '" CASCADE'));
    await migrateTestSchema(pool, schema);

    const store = new SqlExecutionPublicationStore(postgresEngine(pool, { detached: true }));
    const service = new ExecutionPublicationService({
      store,
      resolver: resolverOf([], 'tenant-a', 'owner-user')
    });
    const run = runOf(fakeBinding('tenant-a', 'owner-user', []));
    const first = await service.deriveFromExecution({
      run,
      baseExecutionId: 'exec_1',
      actor: { tenantId: 'tenant-a', userId: 'owner-user' }
    });
    const second = await service.deriveFromExecution({
      run,
      baseExecutionId: 'exec_1',
      actor: { tenantId: 'tenant-a', userId: 'owner-user' }
    });
    if (!first.ok || !second.ok) throw new Error('derive failed');

    expect(first.publication.generation).toBe(1);
    expect(second.publication.generation).toBe(2);
    const storedFirst = await store.get('tenant-a', first.publication.publicationId);
    expect(storedFirst?.status).toBe('superseded');
    expect(storedFirst?.closureDigest).toBe(first.publication.closureDigest);
    expect(isBindingIntact(storedFirst!.binding)).toBe(true);
    const latest = await store.latestApproved('tenant-a', AGENT.agentId, AGENT.installationId);
    expect(latest?.publicationId).toBe(second.publication.publicationId);
    // Tenant isolation: another tenant sees nothing.
    expect(await store.get('tenant-b', first.publication.publicationId)).toBeNull();
  });
});
