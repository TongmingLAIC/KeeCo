import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { historicalAgentStore } from './helpers/historical-agent-store.js';
import { addCurrentAgentColumns, dropCurrentAgentColumns } from './helpers/legacy-agent-schema.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  InMemoryAgentPlatformStore,
  buildAdmissionDecision,
  type AgentPlatformStore,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const clock = () => new Date('2026-09-22T00:00:00Z');
const digest = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
const proof = {
  evidenceSetDigest: digest(1),
  waiverSetDigest: digest(0),
  policyRevision: 'test-policy',
  attestationKeyId: 'test-key',
  attestation: 'EXPLICIT-TEST-FIXTURE',
  actor: 'original-author'
};

async function seed(store: AgentPlatformStore) {
  const lifecycle = new AgentLifecycleService(store, clock);
  const { agent } = await new AgentAuthoringService(store, clock).createAgent({
    tenantId: 'personal',
    name: 'Personal Agent',
    actor: 'person',
    spec: {
      apiVersion: 'agent.tlaic.io/v1alpha1',
      kind: 'Agent',
      metadata: { key: 'personal', name: 'Personal Agent' },
      instructions: { system: 'Help the user.' },
      graph: { nodes: [], controlEdges: [] },
      triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
    }
  });
  const { candidate } = await lifecycle.createCandidate({
    tenantId: 'personal',
    agentId: agent.id,
    requiredSuites: ['test-fixture'],
    actor: 'person'
  });
  const approve = (n = 1, actor = proof.actor) =>
    recordApprovalFixture(store, lifecycle, {
      tenantId: 'personal',
      candidateId: candidate.id,
      outcome: 'approved',
      ...proof,
      evidenceSetDigest: digest(n),
      actor
    });
  const importApproval = (n = 1, actor = proof.actor) =>
    lifecycle.recordDecision({
      tenantId: 'personal',
      candidateId: candidate.id,
      outcome: 'approved',
      ...proof,
      evidenceSetDigest: digest(n),
      actor
    });
  return { store, lifecycle, agent, candidate, approve, importApproval };
}

async function database() {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Integration database required');
  const schema = `admission_commit_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  return { pool, schema };
}

function contract(make: () => Promise<AgentPlatformStore>) {
  it('serializes duplicate decisions and retries after an unobserved commit', async () => {
    const h = await seed(await make());
    const results = await Promise.all(Array.from({ length: 12 }, () => h.approve()));
    expect(new Set(results.map((r) => r.decision.id)).size).toBe(1);
    expect(new Set(results.map((r) => r.revision?.id)).size).toBe(1);
    expect(results[0]!.revision).not.toBeNull();
    const retry = await h.approve(1, 'retrying-author');
    expect(retry).toEqual(results[0]);
    expect(await h.store.listDecisionsForCandidate('personal', h.candidate.id)).toHaveLength(1);
  });

  it('gives reapproval its own revision without reviving the revoked release or installation', async () => {
    const h = await seed(await make());
    const first = await h.approve();
    const releaseInput = {
      tenantId: 'personal',
      agentId: h.agent.id,
      channel: 'stable' as const,
      actor: 'person'
    };
    const { release } = await h.lifecycle.publishRelease({
      ...releaseInput,
      revisionId: first.revision!.id
    });
    await h.lifecycle.install({ ...releaseInput, releaseId: release.id });
    const revoked = await h.lifecycle.recordDecision({
      tenantId: 'personal',
      candidateId: h.candidate.id,
      ...proof,
      outcome: 'revoked',
      supersedesDecisionId: first.decision.id
    });
    const second = await h.approve(2);
    expect(second.revision!.id).not.toBe(first.revision!.id);
    expect(second.revision!.revisionDigest).toBe(first.revision!.revisionDigest);
    expect(second.revision!.decisionId).toBe(second.decision.id);
    expect(revoked.decision.createdAt.getTime()).toBeGreaterThan(
      first.decision.createdAt.getTime()
    );
    expect(second.decision.createdAt.getTime()).toBeGreaterThan(
      revoked.decision.createdAt.getTime()
    );
    expect(await h.lifecycle.admissionStatus('personal', h.candidate.id)).toBe('approved');
    expect(await h.approve()).toEqual(first);
    await expect(
      h.lifecycle.publishRelease({
        ...releaseInput,
        revisionId: first.revision!.id,
        channel: 'beta'
      })
    ).rejects.toMatchObject({ code: 'agent_approval_revoked' });
    await expect(
      h.lifecycle.install({ ...releaseInput, releaseId: release.id })
    ).rejects.toMatchObject({ code: 'agent_approval_revoked' });
    await expect(h.lifecycle.resolvePublishedConfig(releaseInput)).rejects.toMatchObject({
      code: 'agent_release_not_found'
    });
    await expect(h.lifecycle.resolveInstalledConfig(releaseInput)).rejects.toMatchObject({
      code: 'agent_approval_revoked'
    });
    const fresh = await h.lifecycle.publishRelease({
      ...releaseInput,
      revisionId: second.revision!.id
    });
    expect((await h.lifecycle.resolvePublishedConfig(releaseInput)).revision.id).toBe(
      second.revision!.id
    );
    // Publishing a new revision must not silently retarget an old installation.
    await expect(h.lifecycle.resolveInstalledConfig(releaseInput)).rejects.toMatchObject({
      code: 'agent_approval_revoked'
    });
    await h.lifecycle.install({ ...releaseInput, releaseId: fresh.release.id });
    expect((await h.lifecycle.resolveInstalledConfig(releaseInput)).decision.id).toBe(
      second.decision.id
    );
  });

  it('repairs historical approved decisions using their original actor and timestamp', async () => {
    const h = await seed(await make());
    const decision = buildAdmissionDecision({
      ...proof,
      id: 'historical-decision',
      candidate: h.candidate,
      outcome: 'approved',
      reasonCodes: [],
      supersedes: null,
      now: new Date('2020-01-01T00:00:00Z')
    });
    await h.store.insertDecision(decision);
    const repaired = await h.importApproval(1, 'retrying-author');
    expect(repaired.decision).toEqual(decision);
    expect(repaired.revision).toMatchObject({
      decisionId: decision.id,
      createdBy: decision.createdBy,
      createdAt: decision.createdAt,
      canonicalSpec: h.candidate.canonicalSpec
    });
    expect(await h.importApproval()).toEqual(repaired);
  });

  it('serializes concurrent reapproval and revocation without reviving the old decision', async () => {
    const h = await seed(await make());
    const first = await h.approve();
    const [revoked, second] = await Promise.all([
      h.lifecycle.recordDecision({
        tenantId: 'personal',
        candidateId: h.candidate.id,
        ...proof,
        outcome: 'revoked',
        supersedesDecisionId: first.decision.id
      }),
      h.approve(2)
    ]);
    expect(new Set([first, revoked, second].map((r) => r.decision.createdAt.getTime())).size).toBe(
      3
    );
    expect(await h.lifecycle.admissionStatus('personal', h.candidate.id)).toBe('approved');
    expect(second.revision!.decisionId).toBe(second.decision.id);
    await expect(
      h.lifecycle.publishRelease({
        tenantId: 'personal',
        agentId: h.agent.id,
        revisionId: first.revision!.id,
        channel: 'stable',
        actor: 'person'
      })
    ).rejects.toMatchObject({ code: 'agent_approval_revoked' });
  });

  it('refuses to repair a historical decision whose stored provenance is inconsistent', async () => {
    const h = await seed(await make());
    const decision = buildAdmissionDecision({
      ...proof,
      id: 'corrupt-historical-decision',
      candidate: h.candidate,
      outcome: 'approved',
      reasonCodes: [],
      supersedes: null,
      now: clock()
    });
    await h.store.insertDecision({ ...decision, candidateDigest: digest(77) });
    await expect(h.importApproval()).rejects.toMatchObject({ code: 'agent_invalid' });
    expect(await h.store.listRevisions('personal', h.agent.id)).toEqual([]);
  });

  it('replays the exact decision revision beyond the recent revision page', async () => {
    const h = await seed(await make());
    const first = await h.approve();
    for (let i = 1; i <= 201; i++)
      await h.store.insertRevision({
        ...first.revision!,
        id: `authoring-${i}`,
        candidateId: null,
        decisionId: null,
        revisionDigest: digest(i + 100),
        createdAt: new Date(clock().getTime() + i)
      });
    expect(
      (await h.store.listRevisions('personal', h.agent.id, { limit: 200 })).some(
        (r) => r.id === first.revision!.id
      )
    ).toBe(false);
    expect(await h.approve()).toEqual(first);
  });

  it('rejects invalid scope or digest before committing a decision', async () => {
    const h = await seed(await make());
    const decision = buildAdmissionDecision({
      ...proof,
      id: 'invalid-input',
      candidate: h.candidate,
      outcome: 'approved',
      reasonCodes: [],
      supersedes: null,
      now: clock()
    });
    for (const bad of [
      { ...decision, agentId: 'other-agent' },
      { ...decision, decisionDigest: digest(99) }
    ]) {
      await expect(h.store.commitAdmissionDecision(bad, 'unused-revision')).rejects.toMatchObject({
        code: 'agent_invalid'
      });
    }
    expect(await h.store.listDecisionsForCandidate('personal', h.candidate.id)).toEqual([]);
  });

  it('does not leave a decision behind when the revision ID conflicts', async () => {
    const h = await seed(await make());
    const first = await h.approve();
    const decision = buildAdmissionDecision({
      ...proof,
      evidenceSetDigest: digest(2),
      id: 'conflicting-revision-decision',
      candidate: h.candidate,
      outcome: 'approved',
      reasonCodes: [],
      supersedes: null,
      now: clock()
    });
    await expect(h.store.commitAdmissionDecision(decision, first.revision!.id)).rejects.toThrow();
    expect(await h.store.getDecision('personal', decision.id)).toBeNull();
    expect(await h.store.getRevision('personal', first.revision!.id)).toEqual(first.revision);
  });
}

describe('admission commit (memory)', () => contract(async () => new InMemoryAgentPlatformStore()));
const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('admission commit (PostgreSQL)', () => {
  contract(async () => {
    const db = await database();
    await migrateTestSchema(db.pool, db.schema);
    return new SqlAgentPlatformStore(postgresEngine(db.pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
  });

  it('rolls back a failure after the decision INSERT and succeeds on retry', async () => {
    const db = await database();
    await migrateTestSchema(db.pool, db.schema);
    const h = await seed(
      new SqlAgentPlatformStore(postgresEngine(db.pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    );
    await db.pool
      .query(`CREATE FUNCTION fail_revision_for_test() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected revision failure'; END $$;
      CREATE TRIGGER fail_revision_for_test BEFORE INSERT ON agent_revisions
      FOR EACH ROW EXECUTE FUNCTION fail_revision_for_test()`);
    await expect(h.approve()).rejects.toThrow('injected revision failure');
    expect(await h.store.listDecisionsForCandidate('personal', h.candidate.id)).toEqual([]);
    expect(await h.store.listRevisions('personal', h.agent.id)).toEqual([]);
    await db.pool.query('DROP TRIGGER fail_revision_for_test ON agent_revisions');
    expect((await h.approve()).revision).not.toBeNull();
  });

  it('preserves old revisions through migration and admits a distinct new approval', async () => {
    const db = await database();
    const oldMigrations = await mkdtemp(join(tmpdir(), 'keeco-admission-upgrade-'));
    cleanup.push(() => rm(oldMigrations, { recursive: true, force: true }));
    for (const name of await readdir('migrations')) {
      if (/^\d{4}_.*\.sql$/.test(name) && name < '0097')
        await cp(join('migrations', name), join(oldMigrations, name));
    }
    await migrate(db.pool, oldMigrations, db.schema);
    await addCurrentAgentColumns(db.pool);
    const h = await seed(historicalAgentStore(db.pool));
    // Low-level inserts represent an existing pre-upgrade database.
    const decision = buildAdmissionDecision({
      ...proof,
      id: 'legacy-decision',
      candidate: h.candidate,
      outcome: 'approved',
      reasonCodes: [],
      supersedes: null,
      now: clock()
    });
    await h.store.insertDecision(decision);
    await h.store.insertRevision({
      id: 'legacy-revision',
      tenantId: 'personal',
      agentId: h.agent.id,
      canonicalSpec: h.candidate.canonicalSpec,
      behaviorDigest: h.candidate.behaviorDigest,
      revisionDigest: h.candidate.candidateDigest,
      candidateId: h.candidate.id,
      decisionId: decision.id,
      createdBy: decision.createdBy,
      createdAt: clock()
    });
    const before = (await db.pool.query('SELECT * FROM agent_revisions')).rows;
    await dropCurrentAgentColumns(db.pool);
    await migrate(db.pool, resolve('migrations'), db.schema, {
      allowUuidV7DataRewrite: true,
      allowRuntimeIdentityRename: true
    });
    expect((await db.pool.query('SELECT * FROM agent_revisions')).rows).toEqual(before);
    expect((await h.importApproval()).revision!.id).toBe('legacy-revision');
    expect((await h.approve(2)).revision!.id).not.toBe('legacy-revision');
    expect(
      (await db.pool.query("SELECT * FROM agent_revisions WHERE id='legacy-revision'")).rows
    ).toEqual(before);
  });
});
