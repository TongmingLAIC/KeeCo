import { historicalAgentStore } from './helpers/historical-agent-store.js';
import { addCurrentAgentColumns } from './helpers/legacy-agent-schema.js';
import { boundedTestDatabase } from './helpers/bounded-test-database.js';
import { SqliteDatabase, postgresEngine } from '@keeco/storage';
import { SqlAgentPlatformStore, openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import {
  AgentAdmissionService,
  AgentAuthoringService,
  AgentLifecycleService,
  NativeAgentBuildService,
  CandidateConfigurationService,
  InMemoryAgentPlatformStore,
  admissionDigest,
  decisionDigest,
  releaseDigest,
  verifyAdmissionProof,
  validationEvidenceDigest,
  type AgentPlatformStore,
  type AdmissionDecisionRecord,
  type ValidationEvidenceRecord
} from '@keeco/agent-platform';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
const actor = { tenantId: 'personal', userId: 'person' };
const now = new Date('2026-09-22T00:00:00Z');
async function seed(store: AgentPlatformStore) {
  const author = new AgentAuthoringService(store, () => now);
  const { agent } = await author.createAgent({
    tenantId: actor.tenantId,
    actor: actor.userId,
    name: 'Proof',
    spec: {
      apiVersion: 'agent.tlaic.io/v1alpha1',
      kind: 'Agent',
      metadata: { key: 'proof', name: 'Proof' },
      instructions: { system: 'Help.' },
      executionRequirements: {
        deploymentTarget: 'platform',
        networkPolicy: 'isolated',
        sandboxProvider: ''
      }
    }
  });
  const { candidate } = await new NativeAgentBuildService(
    store,
    async () => true,
    () => now
  ).build(actor, { agentId: agent.id, expectedDraftVersion: 1 });
  const target = { agentId: agent.id, candidateId: candidate.id };
  const admission = new AgentAdmissionService(
    store,
    new CandidateConfigurationService(store),
    async () => true,
    () => now
  );
  const lifecycle = new AgentLifecycleService(store, () => now);
  return { store, candidate, agent, admission, lifecycle, target };
}
function rehash(decision: AdmissionDecisionRecord, rows: ValidationEvidenceRecord[]) {
  const altered = {
    ...decision,
    evidenceSetDigest: admissionDigest(rows.map((row) => row.evidenceDigest).sort())
  };
  return { ...altered, decisionDigest: decisionDigest(altered, null) };
}
async function legacyHistory(h: Awaited<ReturnType<typeof seed>>) {
  const { decision, revision } = await h.lifecycle.recordDecision({
    tenantId: actor.tenantId,
    candidateId: h.candidate.id,
    outcome: 'approved',
    evidenceSetDigest: admissionDigest('legacy'),
    waiverSetDigest: admissionDigest([]),
    policyRevision: 'legacy',
    attestationKeyId: 'operator',
    attestation: 'OPERATOR-CLAIM',
    actor: actor.userId
  });
  const base = {
    id: 'legacy-release',
    tenantId: actor.tenantId,
    agentId: h.agent.id,
    revisionId: revision!.id,
    revisionDigest: revision!.revisionDigest,
    channel: 'stable' as const,
    audience: 'store' as const,
    releaseNotes: 'historical',
    rolloutConstraints: [],
    createdBy: actor.userId,
    createdAt: now
  };
  const release = { ...base, releaseDigest: releaseDigest(base) };
  await h.store.insertRelease(release);
  const installation = {
    id: 'legacy-install',
    tenantId: actor.tenantId,
    agentId: h.agent.id,
    releaseId: release.id,
    status: 'installed' as const,
    version: 1,
    installedBy: actor.userId,
    createdAt: now,
    updatedAt: now,
    uninstalledAt: null
  };
  await h.store.saveInstallation(installation, null);
  return { decision, revision: revision!, release, installation };
}
function contract(make: () => Promise<AgentPlatformStore>) {
  it('proves the exact admitted release without creating a legacy installation or selecting the latest head', async () => {
    const h = await seed(await make());
    const first = await h.admission.requestAdmission(actor, h.target);
    const published = await h.lifecycle.publishRelease({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      revisionId: first.revision!.id,
      channel: 'stable',
      actor: actor.userId
    });
    const input = {
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      releaseId: published.release.id
    };
    expect(await h.store.getInstallation(actor.tenantId, h.agent.id)).toBeNull();
    const resolved = await h.lifecycle.resolveReleaseConfig(input);
    expect(resolved.decision.id).toBe(first.decision.id);
    expect(resolved.release.id).toBe(published.release.id);
    expect(resolved).not.toHaveProperty('installation');
    const draft = (await h.store.getDraft(actor.tenantId, h.agent.id))!;
    await new AgentAuthoringService(h.store, () => now).updateDraft({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      actor: actor.userId,
      expectedVersion: draft.version,
      spec: { ...draft.spec, instructions: { system: 'Changed instruction.' } }
    });
    const next = await new NativeAgentBuildService(
      h.store,
      async () => true,
      () => now
    ).build(actor, { agentId: h.agent.id, expectedDraftVersion: draft.version + 1 });
    const approved = await h.admission.requestAdmission(actor, {
      agentId: h.agent.id,
      candidateId: next.candidate.id
    });
    await h.lifecycle.publishRelease({
      ...input,
      revisionId: approved.revision!.id,
      channel: 'stable',
      actor: actor.userId
    });
    expect((await h.lifecycle.resolveReleaseConfig(input)).canonicalSpec.instructions.system).toBe(
      'Help.'
    );
    await expect(
      h.lifecycle.resolveReleaseConfig({ ...input, tenantId: 'other' })
    ).rejects.toMatchObject({ code: 'agent_binding_drift' });
    await expect(
      h.lifecycle.resolveReleaseConfig({ ...input, agentId: 'other' })
    ).rejects.toMatchObject({ code: 'agent_binding_drift' });
    await h.lifecycle.revokeRelease({ ...input, reasonCode: 'test-revoked', actor: actor.userId });
    await expect(h.lifecycle.resolveReleaseConfig(input)).rejects.toMatchObject({
      code: 'agent_release_revoked'
    });
    expect(await h.store.getInstallation(actor.tenantId, h.agent.id)).toBeNull();
  });

  it('accepts actual server evidence after reconstruction and checks expiry at approval time only', async () => {
    const h = await seed(await make());
    const { decision, revision } = await h.admission.requestAdmission(actor, h.target);
    await expect(verifyAdmissionProof(h.store, h.candidate, decision)).resolves.toBeUndefined();
    const reopened = new AgentLifecycleService(h.store, () => new Date(now.getTime() + 86_400_000));
    const { release } = await reopened.publishRelease({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      revisionId: revision!.id,
      channel: 'stable',
      actor: actor.userId
    });
    await reopened.install({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      releaseId: release.id,
      actor: actor.userId
    });
    expect(
      (await reopened.resolveInstalledConfig({ tenantId: actor.tenantId, agentId: h.agent.id }))
        .decision.id
    ).toBe(decision.id);
  });

  it('rejects incomplete, operator, failed, mixed, expired and future-dated batches even with matching aggregate digests', async () => {
    const h = await seed(await make());
    const { decision } = await h.admission.requestAdmission(actor, h.target);
    const batch = decision.attestation.slice('server-record:'.length);
    const original = await h.store.listEvidenceForEvaluation(actor.tenantId, h.candidate.id, batch);
    const variants: Partial<ValidationEvidenceRecord>[] = [
      { executor: 'operator-attestation' },
      { result: 'failed' },
      { candidateId: 'other' },
      { agentId: 'other' },
      { tenantId: 'other' },
      { createdBy: 'other' },
      { policyRevision: 'older-policy' },
      { environmentFingerprint: admissionDigest('other-batch') },
      { expiresAt: decision.createdAt },
      { expiresAt: new Date(now.getTime() + 86_400_000) },
      { createdAt: new Date(decision.createdAt.getTime() + 1) },
      { suite: original[1]!.suite }
    ];
    for (const change of variants) {
      const rows = structuredClone(original);
      const changed = { ...rows[0]!, ...change };
      rows[0] = { ...changed, evidenceDigest: validationEvidenceDigest(changed) };
      vi.spyOn(h.store, 'listEvidenceForEvaluation').mockResolvedValue(rows);
      await expect(
        verifyAdmissionProof(h.store, h.candidate, rehash(decision, rows))
      ).rejects.toMatchObject({ code: 'agent_approval_unverified' });
      vi.restoreAllMocks();
    }
    const missing = original.slice(1);
    vi.spyOn(h.store, 'listEvidenceForEvaluation').mockResolvedValue(missing);
    await expect(
      verifyAdmissionProof(h.store, h.candidate, rehash(decision, missing))
    ).rejects.toMatchObject({ code: 'agent_approval_unverified' });
  });

  it('preserves historical rows, refuses every consumption path, and never retargets an old install after revalidation', async () => {
    const h = await seed(await make());
    const history = await legacyHistory(h);
    const fake = {
      ...history.decision,
      policyRevision: 'keeco-native-admission/v1',
      attestationKeyId: 'server-evaluation-record/v1',
      attestation: `server-record:${admissionDigest('nonexistent-server-batch')}`
    };
    await expect(
      verifyAdmissionProof(h.store, h.candidate, {
        ...fake,
        decisionDigest: decisionDigest(fake, null)
      })
    ).rejects.toMatchObject({ code: 'agent_approval_unverified' });
    const scope = { tenantId: actor.tenantId, agentId: h.agent.id };
    expect(await h.lifecycle.admissionStatus(actor.tenantId, h.candidate.id)).toBe('pending');
    await expect(
      h.lifecycle.publishRelease({
        ...scope,
        revisionId: history.revision.id,
        channel: 'beta',
        actor: actor.userId
      })
    ).rejects.toMatchObject({ code: 'agent_approval_unverified' });
    await expect(
      h.lifecycle.install({ ...scope, releaseId: history.release.id, actor: actor.userId })
    ).rejects.toMatchObject({ code: 'agent_approval_unverified' });
    await expect(h.lifecycle.resolvePublishedConfig(scope)).rejects.toMatchObject({
      code: 'agent_approval_unverified'
    });
    await expect(h.lifecycle.resolveInstalledConfig(scope)).rejects.toMatchObject({
      code: 'agent_approval_unverified'
    });
    const fresh = await h.admission.requestAdmission(actor, h.target);
    expect(fresh.revision!.id).not.toBe(history.revision.id);
    expect(await h.store.getDecision(actor.tenantId, history.decision.id)).toEqual(
      history.decision
    );
    expect(await h.store.getRevision(actor.tenantId, history.revision.id)).toEqual(
      history.revision
    );
    expect(await h.store.getRelease(actor.tenantId, history.release.id)).toEqual(history.release);
    expect(await h.store.getInstallation(actor.tenantId, h.agent.id)).toEqual(history.installation);
    expect(await h.lifecycle.admissionStatus(actor.tenantId, h.candidate.id)).toBe('approved');
    await expect(h.lifecycle.resolveInstalledConfig(scope)).rejects.toMatchObject({
      code: 'agent_approval_unverified'
    });
    const { release } = await h.lifecycle.publishRelease({
      ...scope,
      revisionId: fresh.revision!.id,
      channel: 'stable',
      actor: actor.userId
    });
    await h.lifecycle.install({ ...scope, releaseId: release.id, actor: actor.userId });
    expect((await h.lifecycle.resolveInstalledConfig(scope)).decision.id).toBe(fresh.decision.id);
  });
}
describe('admission consumption (memory)', () =>
  contract(async () => new InMemoryAgentPlatformStore()));
const pg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
async function database(directory = resolve('migrations')) {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('test database required');
  const schema = `proof_${randomBytes(8).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(loaded.database, schema), () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, directory, schema);
  return { pool, schema };
}
pg('admission consumption (PostgreSQL)', () => {
  contract(
    async () =>
      new SqlAgentPlatformStore(postgresEngine((await database()).pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
  );
  it('refuses a stored report snapshot changed after a real approval', async () => {
    const { pool } = await database();
    const h = await seed(
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    );
    const { decision } = await h.admission.requestAdmission(actor, h.target);
    await pool.query(
      "UPDATE agent_evidence SET snapshot=jsonb_set(snapshot,'{result}','\"failed\"') WHERE suite='policy'"
    );
    await expect(verifyAdmissionProof(h.store, h.candidate, decision)).rejects.toMatchObject({
      code: 'agent_approval_unverified'
    });
  });
  it('adds the evaluation index without rewriting historical approvals or their installed resources', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-proof-upgrade-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    for (const name of await readdir('migrations'))
      if (/^\d{4}_.*\.sql$/.test(name) && name < '0100')
        await cp(join('migrations', name), join(dir, name));
    const { pool, schema } = await database(dir);
    await addCurrentAgentColumns(pool);
    const h = await seed(historicalAgentStore(pool));
    await legacyHistory(h);
    const tables = [
      'agent_admission_decisions',
      'agent_revisions',
      'agent_releases',
      'agent_installations'
    ];
    const before = await Promise.all(
      tables.map(async (table) => (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows)
    );
    await cp(
      'migrations/0100_agent_evidence_evaluation.sql',
      join(dir, '0100_agent_evidence_evaluation.sql')
    );
    await migrate(pool, dir, schema, {
      allowUuidV7DataRewrite: true,
      allowRuntimeIdentityRename: true
    });
    const after = await Promise.all(
      tables.map(async (table) => (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows)
    );
    expect(after).toEqual(before);
    expect(await h.lifecycle.admissionStatus(actor.tenantId, h.candidate.id)).toBe('pending');
    expect(
      (
        await pool.query(
          "SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND indexname='agent_evidence_evaluation'",
          [schema]
        )
      ).rowCount
    ).toBe(1);
  });
});

// Same publication/admission contract on a disposable SQLite owner.
describe('SQLite native publication authority', () => {
  contract(async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-agent-platform-contract-'));
    const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    cleanup.push(async () => {
      try {
        await db.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    return openSqliteAgentPlatformStore(db);
  });
});
