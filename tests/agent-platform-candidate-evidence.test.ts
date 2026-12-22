import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  CandidateEvidenceService,
  InMemoryAgentPlatformStore,
  decodeValidationEvidenceSnapshot,
  encodeValidationEvidenceSnapshot,
  newValidationEvidence,
  normalizeValidationFindings,
  validationEvidenceDigest,
  type AgentPlatformStore,
  type EvidenceProducerIdentity,
  type RecordEvidenceCommand,
  type ValidationFinding,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

/**
 * P12c batch 6 b-4d contract: candidate validation evidence (legacy
 * RecordEvidence / ListEvidence). Runs identically against the in-memory and
 * PostgreSQL adapters; the producer identity is the explicit port replacing
 * the legacy context-carried EvidenceProducerIdentity.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const dg = (fill: string) => `sha256:${fill.repeat(64)}`;
const NOW = new Date('2026-09-18T00:00:00.000Z');
const ACTOR = { tenantId: 't1', userId: 'author-1' };
const PRODUCER: EvidenceProducerIdentity = {
  id: 'agent-lifecycle-validator-v1',
  allowedSuites: ['suite-smoke', 'workflow-static']
};

const FINDING: ValidationFinding = {
  code: 'WorkflowStatic.InvalidEdge',
  path: '/nodes/n1/outputs/out',
  nodeId: 'n1',
  port: 'out',
  expressionPath: '',
  expected: 'connected output',
  actual: 'dangling',
  message: 'Output port is not connected.'
};

interface Harness {
  authoring: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  store: AgentPlatformStore;
  service: CandidateEvidenceService;
}

// Tenant-wide display-name uniqueness: repeated seeds in one harness need
// distinct names; the first seed keeps the historical name.
const seedNames = new WeakMap<Harness, number>();
function nextSeedName(h: Harness): string {
  const n = (seedNames.get(h) ?? 0) + 1;
  seedNames.set(h, n);
  return n === 1 ? 'Support Bot' : `Support Bot ${n}`;
}

async function seeded(h: Harness, requiredSuites: string[] = ['suite-smoke']) {
  const name = nextSeedName(h);
  const { agent } = await h.authoring.createAgent({
    tenantId: 't1',
    name,
    actor: 'author-1',
    spec: {
      apiVersion: 'agent.tlaic.io/v1alpha1',
      kind: 'Agent',
      metadata: { key: 'support-bot', name },
      instructions: { system: 'You help users.' }
    }
  });
  const { candidate } = await h.lifecycle.createCandidate({
    tenantId: 't1',
    agentId: agent.id,
    requiredSuites,
    actor: 'author-1'
  });
  return { agent, candidate };
}

function command(
  agentId: string,
  candidateId: string,
  overrides: Partial<RecordEvidenceCommand> = {}
): RecordEvidenceCommand {
  return {
    agentId,
    candidateId,
    suite: 'suite-smoke',
    environmentFingerprint: dg('a'),
    policyRevision: 'policy/2026-09',
    result: 'passed',
    payloadDigest: dg('b'),
    findings: [],
    ...overrides
  };
}

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`candidate evidence (${label})`, () => {
    it('records passed evidence and replays idempotently by digest', async () => {
      const h = await make();
      const { agent, candidate } = await seeded(h);
      const evidence = await h.service.recordEvidence(
        ACTOR,
        PRODUCER,
        command(agent.id, candidate.id)
      );
      expect(evidence.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
      expect(evidence.suite).toBe('suite-smoke');
      expect(evidence.executor).toBe(PRODUCER.id);
      expect(evidence.result).toBe('passed');
      expect(evidence.reasonCodes).toEqual([]);
      expect(evidence.findings).toEqual([]);
      expect(evidence.expiresAt).toBeNull();
      expect(evidence.evidenceDigest).toBe(validationEvidenceDigest(evidence));

      const replay = await h.service.recordEvidence(
        ACTOR,
        PRODUCER,
        command(agent.id, candidate.id)
      );
      expect(replay.id).toBe(evidence.id);
      expect(replay.evidenceDigest).toBe(evidence.evidenceDigest);

      const listed = await h.service.listEvidence(ACTOR, agent.id, candidate.id);
      expect(listed.map((entry) => entry.id)).toEqual([evidence.id]);
      expect(listed[0]).toEqual(evidence);
    });

    it('records failed evidence with normalized findings and derived reason codes', async () => {
      const h = await make();
      const { agent, candidate } = await seeded(h);
      const expiry = new Date(Date.now() + 86_400_000);
      const evidence = await h.service.recordEvidence(
        ACTOR,
        PRODUCER,
        command(agent.id, candidate.id, {
          result: 'failed',
          findings: [
            { ...FINDING, code: 'WorkflowStatic.MissingInput', path: '/nodes/n2/inputs/in' },
            FINDING
          ],
          expiresAt: expiry
        })
      );
      expect(evidence.result).toBe('failed');
      // Findings sorted by (code, path, expected, actual, message); codes
      // deduped + sorted into reasonCodes.
      expect(evidence.findings.map((finding) => finding.code)).toEqual([
        'WorkflowStatic.InvalidEdge',
        'WorkflowStatic.MissingInput'
      ]);
      expect(evidence.reasonCodes).toEqual([
        'WorkflowStatic.InvalidEdge',
        'WorkflowStatic.MissingInput'
      ]);
      expect(evidence.expiresAt!.getTime()).toBe(expiry.getTime());
      expect(evidence.evidenceDigest).toBe(validationEvidenceDigest(evidence));

      const listed = await h.service.listEvidence(ACTOR, agent.id, candidate.id);
      expect(listed[0]).toEqual(evidence);
    });

    it('enforces the producer identity, suite authorization and suite membership', async () => {
      const h = await make();
      const { agent, candidate } = await seeded(h);
      await expect(
        h.service.recordEvidence(ACTOR, null, command(agent.id, candidate.id))
      ).rejects.toMatchObject({ code: 'evidence_producer_identity_required' });
      await expect(
        h.service.recordEvidence(
          ACTOR,
          PRODUCER,
          command(agent.id, candidate.id, { suite: 'safety' })
        )
      ).rejects.toMatchObject({ code: 'evidence_producer_suite_forbidden' });
      await expect(
        h.service.recordEvidence(
          ACTOR,
          { id: 'external-prober', allowedSuites: ['policy'] },
          command(agent.id, candidate.id, { suite: 'policy' })
        )
      ).rejects.toMatchObject({ code: 'validation_suite_not_required' });
      await expect(
        h.service.recordEvidence(ACTOR, PRODUCER, command(agent.id, 'cnd_missing'))
      ).rejects.toMatchObject({ code: 'agent_candidate_not_found' });
      await expect(
        h.service.recordEvidence(ACTOR, PRODUCER, command('agt_other', candidate.id))
      ).rejects.toMatchObject({ code: 'agent_candidate_not_found' });
    });

    it('rejects failed evidence without findings and invalid identities', async () => {
      const h = await make();
      const { agent, candidate } = await seeded(h);
      await expect(
        h.service.recordEvidence(
          ACTOR,
          PRODUCER,
          command(agent.id, candidate.id, { result: 'failed' })
        )
      ).rejects.toMatchObject({ code: 'validation_evidence_invalid' });
      await expect(
        h.service.recordEvidence(
          ACTOR,
          PRODUCER,
          command(agent.id, candidate.id, { environmentFingerprint: 'not-a-digest' })
        )
      ).rejects.toMatchObject({ code: 'validation_evidence_invalid' });
      await expect(
        h.service.recordEvidence(
          ACTOR,
          PRODUCER,
          command(agent.id, candidate.id, {
            result: 'failed',
            findings: [{ ...FINDING, message: 'token=abc123 leaked' }]
          })
        )
      ).rejects.toMatchObject({ code: 'validation_evidence_invalid' });
      await expect(
        h.service.recordEvidence(
          ACTOR,
          PRODUCER,
          command(agent.id, candidate.id, {
            expiresAt: new Date(Date.now() - 86_400_000)
          })
        )
      ).rejects.toMatchObject({ code: 'validation_evidence_invalid' });
    });

    it('lists evidence scoped to the candidate ordered by creation', async () => {
      const h = await make();
      const first = await seeded(h, ['suite-smoke', 'workflow-static']);
      const second = await seeded(h);
      // Fixed incrementing clock makes the (created_at, id) order deterministic.
      let tick = Date.now();
      const clocked = new CandidateEvidenceService(h.store, {
        now: () => new Date((tick += 1000))
      });
      const earlier = await clocked.recordEvidence(
        ACTOR,
        PRODUCER,
        command(first.agent.id, first.candidate.id)
      );
      const later = await clocked.recordEvidence(
        ACTOR,
        PRODUCER,
        command(first.agent.id, first.candidate.id, {
          suite: 'workflow-static',
          payloadDigest: dg('c')
        })
      );
      await clocked.recordEvidence(ACTOR, PRODUCER, command(second.agent.id, second.candidate.id));
      const listed = await h.service.listEvidence(ACTOR, first.agent.id, first.candidate.id);
      expect(listed.map((entry) => entry.id)).toEqual([earlier.id, later.id]);
      expect(await h.service.listEvidence(ACTOR, first.agent.id, 'cnd_missing')).toEqual([]);
    });
  });
}

contractSuite('memory', () => {
  const store = new InMemoryAgentPlatformStore();
  return Promise.resolve({
    authoring: new AgentAuthoringService(store),
    lifecycle: new AgentLifecycleService(store),
    store,
    service: new CandidateEvidenceService(store)
  });
});

describe('validation evidence domain', () => {
  function build(overrides: Partial<Parameters<typeof newValidationEvidence>[0]> = {}) {
    return newValidationEvidence({
      id: 'evd_1',
      candidate: { tenantId: 't1', agentId: 'agt_1', id: 'cnd_1', candidateDigest: dg('7') },
      suite: 'suite-smoke',
      executor: 'agent-lifecycle-validator-v1',
      environmentFingerprint: dg('a'),
      policyRevision: 'policy/2026-09',
      result: 'passed',
      payloadDigest: dg('b'),
      findings: [],
      expiresAt: null,
      actor: 'author-1',
      now: NOW,
      ...overrides
    });
  }

  it('normalizes findings and derives sorted unique reason codes', () => {
    const { findings, reasonCodes } = normalizeValidationFindings([
      { ...FINDING, code: 'B.Code', path: '/b' },
      FINDING,
      { ...FINDING }
    ]);
    expect(findings.map((finding) => finding.code)).toEqual([
      'B.Code',
      'WorkflowStatic.InvalidEdge',
      'WorkflowStatic.InvalidEdge'
    ]);
    expect(reasonCodes).toEqual(['B.Code', 'WorkflowStatic.InvalidEdge']);
  });

  it('rejects inconclusive evidence without findings', () => {
    expect(() => build({ result: 'inconclusive' })).toThrowError(
      expect.objectContaining({ code: 'validation_evidence_invalid' })
    );
  });

  it('snapshot encode/decode round-trips and rejects drift', () => {
    const value = build({ result: 'failed', findings: [FINDING] });
    const snapshot = encodeValidationEvidenceSnapshot(value);
    const decoded = decodeValidationEvidenceSnapshot(snapshot, value.evidenceDigest);
    expect(decoded).toEqual(value);
    const tampered = {
      ...snapshot,
      findings: [{ ...(snapshot['findings'] as unknown[])[0]!, message: 'altered' }]
    };
    expect(() => decodeValidationEvidenceSnapshot(tampered, value.evidenceDigest)).toThrowError(
      expect.objectContaining({ code: 'validation_evidence_invalid' })
    );
    expect(() =>
      decodeValidationEvidenceSnapshot({ ...snapshot, unexpected: true }, value.evidenceDigest)
    ).toThrowError(expect.objectContaining({ code: 'validation_evidence_invalid' }));
    expect(() =>
      decodeValidationEvidenceSnapshot({ ...snapshot, schemaVersion: 'v0' }, value.evidenceDigest)
    ).toThrowError(expect.objectContaining({ code: 'validation_evidence_invalid' }));
  });

  it('keeps expiresAt out of the digest when absent and inside when present', () => {
    const withoutExpiry = build();
    const withExpiry = build({ expiresAt: new Date('2026-09-19T00:00:00.000Z') });
    expect(withoutExpiry.evidenceDigest).not.toBe(withExpiry.evidenceDigest);
    const snapshot = encodeValidationEvidenceSnapshot(withoutExpiry);
    expect(snapshot['expiresAt']).toBeNull();
    expect(encodeValidationEvidenceSnapshot(withExpiry)['expiresAt']).toBe(
      '2026-09-19T00:00:00.000Z'
    );
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('candidate evidence (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    return {
      authoring: new AgentAuthoringService(store),
      lifecycle: new AgentLifecycleService(store),
      store,
      service: new CandidateEvidenceService(store)
    };
  }

  contractSuite('pg', makePg);

  it('enforces digest replay at the database level', async () => {
    const h = await makePg();
    const { agent, candidate } = await seeded(h);
    const evidence = await h.service.recordEvidence(
      ACTOR,
      PRODUCER,
      command(agent.id, candidate.id)
    );
    // The store replays by (tenant, candidate, digest); a raw duplicate id
    // insert still violates the primary key.
    await expect(
      h.store.createOrGetEvidence({ ...evidence, id: 'evd_duplicate' })
    ).resolves.toMatchObject({ created: false });
    const found = await h.store.findEvidenceByDigest('t1', candidate.id, evidence.evidenceDigest);
    expect(found?.id).toBe(evidence.id);
  });
});
