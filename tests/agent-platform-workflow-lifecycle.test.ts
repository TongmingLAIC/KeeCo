import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { openThrowawaySqliteAgentPlatform } from './helpers/sqlite-agent-platform.js';
import {
  AgentPlatformError,
  InMemoryAgentPlatformStore,
  SPEC_CANONICAL_SUITE,
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  newWorkflowReleaseId,
  workflowReleaseDigest,
  type AgentPlatformStore,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

/**
 * P12c batch 4 workflow production chain contract: snapshot → candidate →
 * evidence → computed admission decision → minted revision → release with
 * deployment/runtime/composition pins → revocation. Runs identically against
 * the in-memory and PostgreSQL adapters.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SPEC = {
  apiVersion: 'workflow.tlaic.io/v1alpha1',
  kind: 'Workflow',
  metadata: { key: 'etl-daily', name: 'ETL Daily' },
  graph: { nodes: [{ id: 'n1', kind: 'tool', name: 'Extract' }], controlEdges: [] },
  triggerContract: {
    triggers: [
      { id: 't1', kind: 'schedule', schedule: { cron: '17 9 * * *', timezone: 'Asia/Shanghai' } }
    ]
  }
};

// Declares an external suite the platform cannot run itself.
const SPEC_WITH_SUITE = {
  ...SPEC,
  evaluationPolicy: { requiredSuites: ['suite-e2e'] }
};

interface Harness {
  authoring: WorkflowAuthoringService;
  lifecycle: WorkflowLifecycleService;
  store: AgentPlatformStore;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(AgentPlatformError);
  expect((error as AgentPlatformError).code).toBe(code);
}

async function createdWorkflow(h: Harness, spec: unknown = SPEC, tenantId = 't1') {
  const { workflow } = await h.authoring.createWorkflow({
    tenantId,
    name: 'ETL Daily',
    actor: 'author-1',
    spec
  });
  return workflow;
}

async function approvedCandidate(h: Harness, workflowId: string) {
  const { candidate } = await h.lifecycle.createCandidate({
    tenantId: 't1',
    workflowId,
    actor: 'author-1'
  });
  // The no-suite default requires only the really-executed structural suite.
  await h.lifecycle.recordValidation({
    tenantId: 't1',
    workflowId,
    candidateId: candidate.id,
    actor: 'author-1'
  });
  const { decision, revision } = await h.lifecycle.admitCandidate({
    tenantId: 't1',
    workflowId,
    candidateId: candidate.id,
    actor: 'author-1'
  });
  if (decision.outcome !== 'approved' || !revision)
    throw new Error(`expected approval, got ${decision.outcome}`);
  return { candidate, decision, revision };
}

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`workflow production chain (${label})`, () => {
    it('runs candidate → structural evidence → approval → release → runtime pins → revocation', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);

      // Candidate: created, then replayed by digest.
      const first = await h.lifecycle.createCandidate({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      expect(first.created).toBe(true);
      expect(first.snapshot.purpose).toBe('admission');
      expect(first.candidate.requiredSuites).toEqual([SPEC_CANONICAL_SUITE]);
      expect(first.candidate.snapshotId).toBe(first.snapshot.id);
      const replay = await h.lifecycle.createCandidate({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      expect(replay.created).toBe(false);
      expect(replay.candidate.id).toBe(first.candidate.id);
      expect(replay.snapshot.id).toBe(first.snapshot.id);

      // Structural validation is really executed against the canonical spec.
      const evidence = await h.lifecycle.recordValidation({
        tenantId: 't1',
        workflowId: workflow.id,
        candidateId: first.candidate.id,
        actor: 'author-1'
      });
      expect(evidence).toHaveLength(1);
      expect(evidence[0]?.suite).toBe(SPEC_CANONICAL_SUITE);
      expect(evidence[0]?.result).toBe('passed');
      // Identical evidence replays without a duplicate row.
      const again = await h.lifecycle.recordValidation({
        tenantId: 't1',
        workflowId: workflow.id,
        candidateId: first.candidate.id,
        actor: 'author-1'
      });
      expect(again).toHaveLength(1);

      // Approval mints the revision with provenance.
      const { decision, revision } = await h.lifecycle.admitCandidate({
        tenantId: 't1',
        workflowId: workflow.id,
        candidateId: first.candidate.id,
        actor: 'author-1'
      });
      expect(decision.outcome).toBe('approved');
      expect(revision?.candidateId).toBe(first.candidate.id);
      expect(revision?.decisionId).toBe(decision.id);
      expect(revision?.revisionDigest).toBe(first.candidate.candidateDigest);
      // Re-admission of an approved candidate is refused.
      await expectCode(
        h.lifecycle.admitCandidate({
          tenantId: 't1',
          workflowId: workflow.id,
          candidateId: first.candidate.id,
          actor: 'author-1'
        }),
        'agent_invalid'
      );

      // Release mints deployment/runtime/composition pins; replay is 200-like.
      const published = await h.lifecycle.publishRelease({
        tenantId: 't1',
        workflowId: workflow.id,
        revisionId: revision!.id,
        channel: 'stable',
        releaseNotes: 'first',
        rolloutConstraints: [],
        environmentId: 'env-local',
        actor: 'author-1'
      });
      expect(published.replayed).toBe(false);
      expect(published.runtimeRevision.releaseId).toBe(published.release.id);
      expect(published.runtimeRevision.revisionId).toBe(revision!.id);
      expect(published.runtimeRevision.deploymentRevisionDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(published.runtimeRevision.compositionRevisionDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      const replayed = await h.lifecycle.publishRelease({
        tenantId: 't1',
        workflowId: workflow.id,
        revisionId: revision!.id,
        channel: 'stable',
        environmentId: 'env-local',
        actor: 'author-1'
      });
      expect(replayed.replayed).toBe(true);
      expect(replayed.release.id).toBe(published.release.id);
      expect(replayed.runtimeRevision.id).toBe(published.runtimeRevision.id);

      const runtime = await h.lifecycle.getRuntimeRevision('t1', published.runtimeRevision.id);
      expect(runtime.planDigest).toBe(published.runtimeRevision.planDigest);

      // Revocation is an idempotent tombstone.
      const revoked = await h.lifecycle.revokeRelease({
        tenantId: 't1',
        workflowId: workflow.id,
        releaseId: published.release.id,
        reasonCode: 'rollback',
        actor: 'author-1'
      });
      expect(revoked.replayed).toBe(false);
      const revokedAgain = await h.lifecycle.revokeRelease({
        tenantId: 't1',
        workflowId: workflow.id,
        releaseId: published.release.id,
        reasonCode: 'rollback',
        actor: 'author-1'
      });
      expect(revokedAgain.replayed).toBe(true);
      expect(revokedAgain.revocation.id).toBe(revoked.revocation.id);
      await expect(
        h.lifecycle.publishRelease({
          tenantId: 't1',
          workflowId: workflow.id,
          revisionId: revision!.id,
          channel: 'stable',
          environmentId: 'env-local',
          actor: 'author-1'
        })
      ).rejects.toMatchObject({ code: 'agent_release_revoked' });
    });

    it('leaves no release when runtime pin insertion fails', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const { revision } = await approvedCandidate(h, workflow.id);
      const first = await h.lifecycle.publishRelease({
        tenantId: 't1',
        workflowId: workflow.id,
        revisionId: revision.id,
        channel: 'stable',
        environmentId: 'env-local',
        actor: 'author-1'
      });
      const base = {
        ...first.release,
        id: newWorkflowReleaseId(),
        channel: 'beta' as const
      };
      const release = { ...base, releaseDigest: workflowReleaseDigest(base) };
      const collidingPins = {
        ...first.runtimeRevision,
        releaseId: release.id
      };
      await expect(h.store.commitWorkflowPublication(release, collidingPins)).rejects.toThrow();
      expect(
        (await h.store.listWorkflowReleases('t1', workflow.id)).map((row) => row.channel)
      ).toEqual(['stable']);
      expect(await h.store.getWorkflowRuntimeRevisionForRelease('t1', release.id)).toBeNull();
    });

    it('denies admission when required evidence is missing or failed', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h, SPEC_WITH_SUITE);
      const { candidate } = await h.lifecycle.createCandidate({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      expect(candidate.requiredSuites).toEqual(['suite-e2e']);

      const missing = await h.lifecycle.admitCandidate({
        tenantId: 't1',
        workflowId: workflow.id,
        candidateId: candidate.id,
        actor: 'author-1'
      });
      expect(missing.decision.outcome).toBe('denied');
      expect(missing.decision.reasonCodes).toEqual(['evidence_missing.suite-e2e']);
      expect(missing.revision).toBeNull();

      // Operator-attested failure (recorded, never fabricated) also denies.
      await h.lifecycle.recordValidation({
        tenantId: 't1',
        workflowId: workflow.id,
        candidateId: candidate.id,
        actor: 'author-1',
        suite: 'suite-e2e',
        result: 'failed',
        reasonCodes: ['assertion_mismatch']
      });
      const failed = await h.lifecycle.admitCandidate({
        tenantId: 't1',
        workflowId: workflow.id,
        candidateId: candidate.id,
        actor: 'author-1'
      });
      expect(failed.decision.outcome).toBe('denied');
      expect(failed.decision.reasonCodes).toEqual(['suite_failed.suite-e2e']);
    });

    it('admission revocation supersedes approval and closes publishing', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const { candidate, decision, revision } = await approvedCandidate(h, workflow.id);

      const revoked = await h.lifecycle.revokeAdmission({
        tenantId: 't1',
        workflowId: workflow.id,
        candidateId: candidate.id,
        decisionId: decision.id,
        reasonCodes: ['policy_change'],
        actor: 'author-1'
      });
      expect(revoked.outcome).toBe('revoked');
      expect(revoked.supersedesDecisionId).toBe(decision.id);
      expect(await h.lifecycle.admissionStatus('t1', candidate.id)).toBe('revoked');

      await expectCode(
        h.lifecycle.publishRelease({
          tenantId: 't1',
          workflowId: workflow.id,
          revisionId: revision.id,
          channel: 'stable',
          environmentId: 'env-local',
          actor: 'author-1'
        }),
        'agent_approval_revoked'
      );
      // Revoking the same approval again replays the same revocation decision.
      const replay = await h.lifecycle.revokeAdmission({
        tenantId: 't1',
        workflowId: workflow.id,
        candidateId: candidate.id,
        decisionId: decision.id,
        reasonCodes: ['policy_change'],
        actor: 'author-1'
      });
      expect(replay.id).toBe(revoked.id);
    });

    it('refuses to publish author-pinned revisions and foreign revisions', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const pinned = await h.authoring.pinRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      await expectCode(
        h.lifecycle.publishRelease({
          tenantId: 't1',
          workflowId: workflow.id,
          revisionId: pinned.id,
          channel: 'stable',
          environmentId: 'env-local',
          actor: 'author-1'
        }),
        'agent_approval_required'
      );
      const other = await createdWorkflow(h, {
        ...SPEC,
        metadata: { key: 'other', name: 'Other' }
      });
      const { revision } = await approvedCandidate(h, workflow.id);
      await expectCode(
        h.lifecycle.publishRelease({
          tenantId: 't1',
          workflowId: other.id,
          revisionId: revision.id,
          channel: 'stable',
          environmentId: 'env-local',
          actor: 'author-1'
        }),
        'workflow_revision_not_found'
      );
    });

    it('closes every production read path across tenants', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const { candidate, decision, revision } = await approvedCandidate(h, workflow.id);
      const published = await h.lifecycle.publishRelease({
        tenantId: 't1',
        workflowId: workflow.id,
        revisionId: revision.id,
        channel: 'stable',
        environmentId: 'env-local',
        actor: 'author-1'
      });
      await expectCode(
        h.lifecycle.getCandidate('t2', candidate.id),
        'workflow_candidate_not_found'
      );
      expect(await h.lifecycle.listValidationEvidence('t2', candidate.id)).toEqual([]);
      await expectCode(h.lifecycle.getDecision('t2', decision.id), 'workflow_decision_not_found');
      expect(await h.lifecycle.listReleases('t2', workflow.id)).toEqual([]);
      await expectCode(
        h.lifecycle.getRuntimeRevision('t2', published.runtimeRevision.id),
        'workflow_runtime_revision_not_found'
      );
    });
  });
}

contractSuite('memory', async () => {
  const store = new InMemoryAgentPlatformStore();
  return {
    authoring: new WorkflowAuthoringService(store),
    lifecycle: new WorkflowLifecycleService(store),
    store
  };
});

async function makeSqlite(): Promise<Harness> {
  const store = await openThrowawaySqliteAgentPlatform(cleanup);
  return {
    authoring: new WorkflowAuthoringService(store),
    lifecycle: new WorkflowLifecycleService(store),
    store
  };
}

contractSuite('sqlite', makeSqlite);

it('enforces decision digest uniqueness in SQLite storage', async () => {
  const h = await makeSqlite();
  const workflow = await createdWorkflow(h);
  const { decision } = await approvedCandidate(h, workflow.id);
  await expect(h.store.insertWorkflowDecision({ ...decision })).rejects.toThrow();
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('workflow production chain (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    return {
      authoring: new WorkflowAuthoringService(store),
      lifecycle: new WorkflowLifecycleService(store),
      store
    };
  }

  contractSuite('pg', makePg);

  it('enforces decision digest uniqueness at the database level', async () => {
    const h = await makePg();
    const workflow = await createdWorkflow(h);
    const { decision } = await approvedCandidate(h, workflow.id);
    await expect(h.store.insertWorkflowDecision({ ...decision })).rejects.toThrow();
  });
});
