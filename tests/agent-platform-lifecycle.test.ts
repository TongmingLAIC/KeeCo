import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  InMemoryAgentPlatformStore,
  parseAgentSpec,
  type AgentPlatformStore,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

/**
 * P12b lifecycle contract: candidate → attested decision → admission-minted
 * revision → idempotent release/revocation → installation → published-config
 * resolution. Runs identically against the in-memory and PostgreSQL adapters.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'support-bot', name: 'Support Bot' },
  instructions: { system: 'You help users.' },
  graph: { nodes: [{ id: 'start', kind: 'llm', name: 'Start' }], controlEdges: [] },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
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

interface Harness {
  authoring: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  store: AgentPlatformStore;
}

async function approvedAgent(h: Harness, tenantId = 't1') {
  const { agent } = await h.authoring.createAgent({
    tenantId,
    name: 'Support Bot',
    actor: 'author-1',
    spec: SPEC
  });
  const { candidate } = await h.lifecycle.createCandidate({
    tenantId,
    agentId: agent.id,
    requiredSuites: ['suite-smoke'],
    actor: 'author-1'
  });
  const { decision, revision } = await recordApprovalFixture(h.store, h.lifecycle, {
    tenantId,
    candidateId: candidate.id,
    outcome: 'approved',
    ...DECISION
  });
  if (!revision) throw new Error('approval must mint a revision');
  return { agent, candidate, decision, revision };
}

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`agent lifecycle (${label})`, () => {
    it('runs the full chain: candidate → approval → revision → release → install → resolve', async () => {
      const h = await make();
      const { agent, candidate, decision, revision } = await approvedAgent(h);
      expect(revision.candidateId).toBe(candidate.id);
      expect(revision.decisionId).toBe(decision.id);
      expect(revision.revisionDigest).toBe(candidate.candidateDigest);
      expect(await h.lifecycle.admissionStatus('t1', candidate.id)).toBe('approved');

      const { release, replayed } = await h.lifecycle.publishRelease({
        tenantId: 't1',
        agentId: agent.id,
        revisionId: revision.id,
        channel: 'stable',
        releaseNotes: 'first',
        actor: 'publisher-1'
      });
      expect(replayed).toBe(false);
      expect(release.releaseDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

      const installation = await h.lifecycle.install({
        tenantId: 't1',
        agentId: agent.id,
        releaseId: release.id,
        actor: 'operator-1'
      });
      expect(installation.status).toBe('installed');

      const resolved = await h.lifecycle.resolvePublishedConfig({
        tenantId: 't1',
        agentId: agent.id
      });
      expect(resolved.release.id).toBe(release.id);
      expect(resolved.revision.id).toBe(revision.id);
      // Current asset contract stores the source text as a scalar; translations live in i18n.
      expect(resolved.canonicalSpec.metadata.name).toBe('Support Bot');
    });

    it('replays candidate creation by digest and reuses the revision on double approval', async () => {
      const h = await make();
      const { agent, candidate } = await approvedAgent(h);
      const again = await h.lifecycle.createCandidate({
        tenantId: 't1',
        agentId: agent.id,
        requiredSuites: ['suite-smoke'],
        actor: 'author-1'
      });
      expect(again.replayed).toBe(true);
      expect(again.candidate.id).toBe(candidate.id);

      const second = await recordApprovalFixture(h.store, h.lifecycle, {
        tenantId: 't1',
        candidateId: candidate.id,
        outcome: 'approved',
        ...DECISION
      });
      const revisions = await h.authoring.listRevisions('t1', agent.id);
      expect(revisions).toHaveLength(1);
      expect(second.revision?.id).toBe(revisions[0]?.id);
    });

    it('rejects candidates without suites or with invalid specs', async () => {
      const h = await make();
      const { agent } = await h.authoring.createAgent({
        tenantId: 't1',
        name: 'Bot',
        actor: 'a',
        spec: SPEC
      });
      await expect(
        h.lifecycle.createCandidate({
          tenantId: 't1',
          agentId: agent.id,
          requiredSuites: [],
          actor: 'a'
        })
      ).rejects.toMatchObject({ code: 'agent_invalid' });

      const broken = await h.authoring.createAgent({
        tenantId: 't1',
        name: 'Broken',
        actor: 'a',
        spec: parseAgentSpec({
          apiVersion: 'agent.tlaic.io/v1alpha1',
          kind: 'Agent',
          metadata: { key: 'wip', name: 'WIP' },
          graph: { nodes: [], controlEdges: [{ from: 'x', to: 'y' }] }
        })
      });
      await expect(
        h.lifecycle.createCandidate({
          tenantId: 't1',
          agentId: broken.agent.id,
          requiredSuites: ['s'],
          actor: 'a'
        })
      ).rejects.toMatchObject({ code: 'agent_spec_not_valid' });
    });

    it('refuses to publish author-pinned or unapproved revisions', async () => {
      const h = await make();
      const { agent } = await h.authoring.createAgent({
        tenantId: 't1',
        name: 'Bot',
        actor: 'a',
        spec: SPEC
      });
      // P12a author pin: no admission provenance.
      const pinned = await h.authoring.pinRevision({
        tenantId: 't1',
        agentId: agent.id,
        actor: 'a'
      });
      await expect(
        h.lifecycle.publishRelease({
          tenantId: 't1',
          agentId: agent.id,
          revisionId: pinned.id,
          channel: 'stable',
          actor: 'p'
        })
      ).rejects.toMatchObject({ code: 'agent_approval_required' });
    });

    it('revocation of the approval closes publish and resolution', async () => {
      const h = await make();
      const { agent, candidate, decision, revision } = await approvedAgent(h);
      const { release } = await h.lifecycle.publishRelease({
        tenantId: 't1',
        agentId: agent.id,
        revisionId: revision.id,
        channel: 'stable',
        actor: 'p'
      });

      // Revocation must supersede an APPROVED decision of the same candidate.
      await expect(
        h.lifecycle.recordDecision({
          tenantId: 't1',
          candidateId: candidate.id,
          outcome: 'revoked',
          ...DECISION
        })
      ).rejects.toMatchObject({ code: 'agent_approval_required' });

      const revokedDecision = await h.lifecycle.recordDecision({
        tenantId: 't1',
        candidateId: candidate.id,
        outcome: 'revoked',
        supersedesDecisionId: decision.id,
        reasonCodes: ['policy-breach'],
        ...DECISION
      });
      expect(revokedDecision.decision.supersedesDecisionId).toBe(decision.id);
      expect(await h.lifecycle.admissionStatus('t1', candidate.id)).toBe('revoked');

      await expect(
        h.lifecycle.publishRelease({
          tenantId: 't1',
          agentId: agent.id,
          revisionId: revision.id,
          channel: 'beta',
          actor: 'p'
        })
      ).rejects.toMatchObject({ code: 'agent_approval_revoked' });
      await expect(
        h.lifecycle.resolvePublishedConfig({ tenantId: 't1', agentId: agent.id })
      ).rejects.toMatchObject({ code: 'agent_release_not_found' });
      // The release row itself now fails closed for installs too: the
      // admission behind it is revoked (legacy ExecutionAuthority rule).
      await expect(
        h.lifecycle.install({
          tenantId: 't1',
          agentId: agent.id,
          releaseId: release.id,
          actor: 'op'
        })
      ).rejects.toMatchObject({ code: 'agent_approval_revoked' });
    });

    it('publishes and revokes idempotently; revoked releases refuse installs', async () => {
      const h = await make();
      const { agent, revision } = await approvedAgent(h);
      const first = await h.lifecycle.publishRelease({
        tenantId: 't1',
        agentId: agent.id,
        revisionId: revision.id,
        channel: 'stable',
        actor: 'p'
      });
      const second = await h.lifecycle.publishRelease({
        tenantId: 't1',
        agentId: agent.id,
        revisionId: revision.id,
        channel: 'stable',
        actor: 'p'
      });
      expect(second.replayed).toBe(true);
      expect(second.release.id).toBe(first.release.id);

      const revokeRequest = {
        tenantId: 't1',
        agentId: agent.id,
        releaseId: first.release.id,
        reasonCode: 'security-hold',
        actor: 'p'
      };
      await expect(
        h.lifecycle.revokeRelease({
          ...revokeRequest,
          authorizeStoreRelease: async () => false
        })
      ).rejects.toMatchObject({ code: 'agent_admission_forbidden' });
      await expect(
        h.lifecycle.revokeRelease({
          ...revokeRequest,
          agentId: 'other-agent'
        })
      ).rejects.toMatchObject({ code: 'agent_release_not_found' });
      const revoke1 = await h.lifecycle.revokeRelease({
        tenantId: 't1',
        releaseId: first.release.id,
        reasonCode: 'security-hold',
        actor: 'p'
      });
      const revoke2 = await h.lifecycle.revokeRelease({
        tenantId: 't1',
        releaseId: first.release.id,
        reasonCode: 'security-hold',
        actor: 'p'
      });
      expect(revoke2.replayed).toBe(true);
      expect(revoke2.revocation.id).toBe(revoke1.revocation.id);
      await expect(h.lifecycle.listReleaseHistory('t1', agent.id, 'p')).resolves.toEqual([
        { release: first.release, revocation: revoke1.revocation }
      ]);
      await expect(
        h.lifecycle.publishRelease({
          tenantId: 't1',
          agentId: agent.id,
          revisionId: revision.id,
          channel: 'stable',
          actor: 'p'
        })
      ).rejects.toMatchObject({ code: 'agent_release_revoked' });

      await expect(
        h.lifecycle.install({
          tenantId: 't1',
          agentId: agent.id,
          releaseId: first.release.id,
          actor: 'op'
        })
      ).rejects.toMatchObject({ code: 'agent_release_revoked' });
      await expect(
        h.lifecycle.resolvePublishedConfig({ tenantId: 't1', agentId: agent.id })
      ).rejects.toMatchObject({ code: 'agent_release_not_found' });
    });

    it('uninstall tombstones and reinstall moves the pin under CAS', async () => {
      const h = await make();
      const { agent, revision } = await approvedAgent(h);
      const { release } = await h.lifecycle.publishRelease({
        tenantId: 't1',
        agentId: agent.id,
        revisionId: revision.id,
        channel: 'beta',
        actor: 'p'
      });
      await h.lifecycle.install({
        tenantId: 't1',
        agentId: agent.id,
        releaseId: release.id,
        actor: 'op'
      });
      const removed = await h.lifecycle.uninstall({
        tenantId: 't1',
        agentId: agent.id,
        actor: 'op'
      });
      expect(removed.status).toBe('uninstalled');
      expect(removed.uninstalledAt).not.toBeNull();
      await expect(
        h.lifecycle.uninstall({ tenantId: 't1', agentId: agent.id, actor: 'op' })
      ).rejects.toMatchObject({ code: 'agent_installation_not_found' });
      const reinstalled = await h.lifecycle.install({
        tenantId: 't1',
        agentId: agent.id,
        releaseId: release.id,
        actor: 'op'
      });
      expect(reinstalled.status).toBe('installed');
      expect(reinstalled.version).toBe(3);
    });

    it('rejects malformed decision hygiene and closes foreign tenants', async () => {
      const h = await make();
      const { agent, candidate } = await approvedAgent(h);
      await expect(
        h.lifecycle.recordDecision({
          tenantId: 't1',
          candidateId: candidate.id,
          outcome: 'denied',
          ...DECISION,
          attestation: 'has spaces and\nnewline'
        })
      ).rejects.toMatchObject({ code: 'agent_invalid' });
      await expect(
        h.lifecycle.recordDecision({
          tenantId: 't1',
          candidateId: candidate.id,
          outcome: 'denied',
          ...DECISION,
          reasonCodes: ['bad code!']
        })
      ).rejects.toMatchObject({ code: 'agent_invalid' });

      await expect(h.lifecycle.getCandidate('t2', candidate.id)).rejects.toMatchObject({
        code: 'agent_candidate_not_found'
      });
      await expect(
        h.lifecycle.resolvePublishedConfig({ tenantId: 't2', agentId: agent.id })
      ).rejects.toMatchObject({ code: 'agent_release_not_found' });
      expect(await h.lifecycle.listInstallations('t2')).toEqual([]);
    });
  });
}

contractSuite('memory', () => {
  const store = new InMemoryAgentPlatformStore();
  return Promise.resolve({
    authoring: new AgentAuthoringService(store),
    lifecycle: new AgentLifecycleService(store),
    store
  });
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('agent lifecycle (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `agent_lifecycle_${randomBytes(6).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(fileConfig.database, schema), () => {});
    cleanup.push(async () => {
      await dropTestSchema(pool, schema);
      await pool.end();
    });
    await migrateTestSchema(pool, schema);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    return {
      authoring: new AgentAuthoringService(store),
      lifecycle: new AgentLifecycleService(store),
      store
    };
  }

  contractSuite('pg', makePg);

  it('enforces decision digest uniqueness at the database level', async () => {
    const h = await makePg();
    const { candidate } = await approvedAgent(h);
    const payload = {
      tenantId: 't1',
      candidateId: candidate.id,
      outcome: 'denied' as const,
      ...DECISION
    };
    const first = await h.lifecycle.recordDecision(payload);
    // The service replays an identical decision body by digest; the store
    // itself stays strict — a direct duplicate insert violates uniqueness.
    await expect(h.store.insertDecision({ ...first.decision })).rejects.toThrow();
  });
});
