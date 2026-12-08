import { boundedTestDatabase } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { buildApp } from '../apps/api/src/app.js';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  AgentAdmissionService,
  AgentAuthoringService,
  AgentLifecycleService,
  CandidateConfigurationService,
  CandidateEvidenceService,
  InMemoryAgentPlatformStore,
  NativeAgentBuildService,
  AgentPlatformError,
  type AgentPlatformStore,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
const actor = { tenantId: 'personal', userId: 'owner' };
async function seed(store: AgentPlatformStore, extra: string[] = []) {
  const author = new AgentAuthoringService(store);
  const { agent } = await author.createAgent({
    tenantId: actor.tenantId,
    actor: actor.userId,
    name: 'Admission',
    spec: {
      apiVersion: 'agent.tlaic.io/v1alpha1',
      kind: 'Agent',
      metadata: { key: 'admission', name: 'Admission' },
      instructions: { system: 'Help.' },
      executionRequirements: {
        deploymentTarget: 'platform',
        sandboxProvider: '',
        networkPolicy: 'isolated'
      },
      evaluationPolicy: { requiredSuites: extra },
      graph: { nodes: [], controlEdges: [] }
    }
  });
  const authorize = async (who: typeof actor) => who.userId === actor.userId;
  const { candidate, artifact } = await new NativeAgentBuildService(store, authorize).build(actor, {
    agentId: agent.id,
    expectedDraftVersion: 1
  });
  const configuration = new CandidateConfigurationService(store);
  const service = new AgentAdmissionService(store, configuration, authorize);
  const target = { agentId: agent.id, candidateId: candidate.id };
  return { store, service, configuration, target, candidate, artifact, authorize };
}

function contract(make: () => Promise<AgentPlatformStore>) {
  it('executes every platform suite and produces a real approval; revoke/reapprove keeps the old release revoked', async () => {
    const h = await seed(await make());
    const report = await h.service.validate(actor, h.target);
    expect(report).toHaveLength(5);
    expect(report.every((row) => row.result === 'passed')).toBe(true);
    const first = await h.service.requestAdmission(actor, h.target);
    expect(first.decision.outcome).toBe('approved');
    expect(first.revision!.decisionId).toBe(first.decision.id);
    const lifecycle = new AgentLifecycleService(h.store);
    const { release } = await lifecycle.publishRelease({
      tenantId: actor.tenantId,
      agentId: h.target.agentId,
      revisionId: first.revision!.id,
      channel: 'stable',
      actor: actor.userId
    });
    await lifecycle.install({
      tenantId: actor.tenantId,
      agentId: h.target.agentId,
      releaseId: release.id,
      actor: actor.userId
    });
    expect(
      (
        await lifecycle.resolveInstalledConfig({
          tenantId: actor.tenantId,
          agentId: h.target.agentId
        })
      ).decision.id
    ).toBe(first.decision.id);
    await h.service.revoke(actor, { ...h.target, decisionId: first.decision.id });
    const second = await h.service.requestAdmission(actor, h.target);
    expect(second.decision.id).not.toBe(first.decision.id);
    await expect(
      lifecycle.resolveInstalledConfig({ tenantId: actor.tenantId, agentId: h.target.agentId })
    ).rejects.toMatchObject({ code: 'agent_approval_revoked' });
  });

  it('does not trust a stored passed operator report for a missing extra suite', async () => {
    const h = await seed(await make(), ['custom-safety']);
    await new CandidateEvidenceService(h.store).recordOperatorAttestation(actor, {
      ...h.target,
      suite: 'custom-safety',
      result: 'passed'
    });
    const result = await h.service.requestAdmission(actor, h.target);
    expect(result.decision.outcome).toBe('denied');
    expect(result.revision).toBeNull();
    expect(result.decision.reasonCodes).toContain('agent_validation_unavailable');
  });

  it('refuses mismatched scope, unauthorized authors and unsupported or corrupted bytes', async () => {
    const h = await seed(await make());
    await expect(
      h.service.requestAdmission({ ...actor, tenantId: 'other' }, h.target)
    ).rejects.toMatchObject({ code: 'agent_candidate_not_found' });
    await expect(
      h.service.requestAdmission({ ...actor, userId: 'other' }, h.target)
    ).rejects.toMatchObject({ code: 'agent_admission_forbidden' });
    vi.spyOn(h.store, 'getCandidateArtifactRevision').mockResolvedValue({
      ...h.artifact,
      nativeBundle: '{}'
    });
    const denied = await h.service.requestAdmission(actor, h.target);
    expect(denied.decision.outcome).toBe('denied');
    expect(denied.revision).toBeNull();
    expect(denied.decision.reasonCodes).toContain('native_artifact_invalid');
  });

  it('never writes approval after a report persistence fault or expiry', async () => {
    const h = await seed(await make());
    const write = h.store.createOrGetEvidence.bind(h.store);
    const fault = vi.spyOn(h.store, 'createOrGetEvidence').mockImplementation(async (row) => {
      if (row.suite === 'policy') throw new Error('injected evidence write fault');
      return write(row);
    });
    await expect(h.service.requestAdmission(actor, h.target)).rejects.toThrow(
      'injected evidence write fault'
    );
    expect(await h.store.listDecisionsForCandidate(actor.tenantId, h.candidate.id)).toEqual([]);
    fault.mockRestore();
    let time = Date.now();
    const expiring = new AgentAdmissionService(
      h.store,
      h.configuration,
      h.authorize,
      () => new Date(time)
    );
    vi.spyOn(h.store, 'createOrGetEvidence').mockImplementation(async (row) => {
      const result = await write(row);
      if (row.suite === 'policy') time += 6 * 60_000;
      return result;
    });
    await expect(expiring.requestAdmission(actor, h.target)).rejects.toMatchObject({
      code: 'agent_validation_expired'
    });
    expect(await h.store.listDecisionsForCandidate(actor.tenantId, h.candidate.id)).toEqual([]);
  });

  it('rechecks dependency authority after reports and never promotes previous passed evidence', async () => {
    const h = await seed(await make());
    await h.service.validate(actor, h.target);
    const resolveConfiguration = h.configuration.resolveCandidateConfiguration.bind(
      h.configuration
    );
    let count = 0;
    vi.spyOn(h.configuration, 'resolveCandidateConfiguration').mockImplementation(
      async (...args) => {
        if (++count > 1)
          throw new AgentPlatformError('deployment_dependency_unresolved', 'revoked dependency');
        return resolveConfiguration(...args);
      }
    );
    await expect(h.service.requestAdmission(actor, h.target)).rejects.toMatchObject({
      code: 'deployment_dependency_unresolved'
    });
    expect(await h.store.listDecisionsForCandidate(actor.tenantId, h.candidate.id)).toEqual([]);
  });

  it('refuses author revocation between report persistence and decision commit', async () => {
    const h = await seed(await make());
    let allowed = true;
    const service = new AgentAdmissionService(h.store, h.configuration, async () => allowed);
    const write = h.store.createOrGetEvidence.bind(h.store);
    vi.spyOn(h.store, 'createOrGetEvidence').mockImplementation(async (row) => {
      const result = await write(row);
      if (row.suite === 'policy') allowed = false;
      return result;
    });
    await expect(service.requestAdmission(actor, h.target)).rejects.toMatchObject({
      code: 'agent_admission_forbidden'
    });
    expect(await h.store.listDecisionsForCandidate(actor.tenantId, h.candidate.id)).toEqual([]);
  });

  it('refuses an evaluation that expires during the final dependency recheck', async () => {
    const h = await seed(await make());
    let time = Date.now();
    let count = 0;
    const resolveConfiguration = h.configuration.resolveCandidateConfiguration.bind(
      h.configuration
    );
    vi.spyOn(h.configuration, 'resolveCandidateConfiguration').mockImplementation(
      async (...args) => {
        const result = await resolveConfiguration(...args);
        if (++count === 2) time += 6 * 60_000;
        return result;
      }
    );
    const service = new AgentAdmissionService(
      h.store,
      h.configuration,
      h.authorize,
      () => new Date(time)
    );
    await expect(service.requestAdmission(actor, h.target)).rejects.toMatchObject({
      code: 'agent_validation_expired'
    });
    expect(await h.store.listDecisionsForCandidate(actor.tenantId, h.candidate.id)).toEqual([]);
  });
}
describe('server admission (memory)', () => contract(async () => new InMemoryAgentPlatformStore()));
const pg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
async function database() {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('test database required');
  const schema = `admission_${randomBytes(8).toString('hex')}`;
  const config = boundedTestDatabase(loaded.database, schema);
  const pool = createPool(config, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  return { pool, config };
}
pg('server admission (PostgreSQL)', () => {
  contract(
    async () =>
      new SqlAgentPlatformStore(postgresEngine((await database()).pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
  );
  it('rechecks a real account disabled by the database after the last report', async () => {
    const { pool, config } = await database();
    const { app } = await buildApp(
      configSchema.parse({ logging: { level: 'silent' }, database: config })
    );
    cleanup.push(() => app.close());
    const register = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'admission-person@example.test', password: 'admission-person-password-123' }
    });
    expect(register.statusCode, register.body).toBe(201);
    const raw = register.headers['set-cookie'];
    const headers = { cookie: (Array.isArray(raw) ? raw[0]! : raw!).split(';')[0]! };
    const me = (await app.inject({ url: '/api/v1/me', headers })).json();
    await pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [me.id]);
    await pool.query("UPDATE identity_users SET roles='[]'::jsonb WHERE id=$1", [me.id]);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers,
      payload: {
        name: 'Account revocation',
        spec: {
          apiVersion: 'agent.tlaic.io/v1alpha1',
          kind: 'Agent',
          metadata: { key: 'account-revocation', name: 'Account revocation' },
          instructions: { system: 'Help.' },
          executionRequirements: {
            deploymentTarget: 'platform',
            sandboxProvider: '',
            networkPolicy: 'isolated'
          }
        }
      }
    });
    expect(created.statusCode, created.body).toBe(201);
    const agentId = created.json().id as string;
    const built = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/candidates/build?agentId=${agentId}`,
      headers,
      payload: { expectedDraftVersion: 1 }
    });
    expect(built.statusCode, built.body).toBe(201);
    const candidateId = built.json().candidate.id as string;
    await pool.query(`CREATE FUNCTION disable_admission_author() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.suite = 'policy' THEN
          UPDATE identity_accounts SET status='disabled' WHERE id IN
            (SELECT account_id FROM identity_account_memberships WHERE user_id=NEW.created_by);
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER disable_admission_author AFTER INSERT ON agent_evidence
      FOR EACH ROW EXECUTE FUNCTION disable_admission_author();`);
    const admitted = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/candidates/admission-decisions?agentId=${agentId}&candidateId=${candidateId}`,
      headers,
      payload: {}
    });
    expect(admitted.statusCode, admitted.body).toBe(403);
    expect(admitted.json().error.code).toBe('agent_admission_forbidden');
    expect(
      (await pool.query('SELECT count(*)::int AS count FROM agent_admission_decisions')).rows[0]
        .count
    ).toBe(0);
    expect(
      (await pool.query('SELECT count(*)::int AS count FROM agent_evidence')).rows[0].count
    ).toBe(5);
  });
});
