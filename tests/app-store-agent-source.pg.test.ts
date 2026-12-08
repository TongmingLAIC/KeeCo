import { pgAppStoreInstallations } from './helpers/app-store-pg.js';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { beforeAll, afterAll } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlAgentPlatformStore } from '@keeco/agent-platform';
import { SqlAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { agentStoreSourceContract } from './helpers/app-store-agent-source.js';
const schema = `store_agent_${randomBytes(6).toString('hex')}`;
let pool: Pool;
beforeAll(async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Real isolated PostgreSQL required');
  pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  await migrate(pool, resolve('migrations'), schema);
}, 60000);
afterAll(async () => {
  if (pool) {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
});
agentStoreSourceContract(async () => ({
  store: new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
    personalDataOwner: 'accountId'
  }),
  catalog: new SqlAppStoreCatalog(postgresEngine(pool)),
  installations: pgAppStoreInstallations(pool),
  async failPublication(enabled) {
    await pool.query(
      'DROP TRIGGER IF EXISTS fail_agent_publication ON plugin_resource_publication_admissions'
    );
    if (enabled) {
      await pool.query(
        "CREATE OR REPLACE FUNCTION fail_agent_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated_publication_failure'; END $$"
      );
      await pool.query(
        'CREATE TRIGGER fail_agent_publication BEFORE INSERT ON plugin_resource_publication_admissions FOR EACH ROW EXECUTE FUNCTION fail_agent_publication()'
      );
    }
  },
  async close() {}
}));

import { expect, it } from 'vitest';
import {
  NativeAgentBuildService,
  AgentAdmissionService,
  CandidateConfigurationService,
  AgentLifecycleService
} from '@keeco/agent-platform';
import { AgentPublicationSource } from '../packages/plugins/dist/modules/agents/publication.js';
import { seedAgentSource } from './helpers/agent-source-evidence.js';
it('rereads actual artifact bytes and sealed candidate evidence instead of accepting stored digest labels', async () => {
  const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const catalog = new SqlAppStoreCatalog(postgresEngine(pool));
  const { scope, agent } = await seedAgentSource(store);
  const owner = { kind: 'account' as const, id: scope.userId };
  const principal = {
    kind: 'account' as const,
    accountId: owner.id,
    scope,
    proof: { kind: 'session' as const, sessionId: agent.id }
  };
  const { candidate, artifact } = await new NativeAgentBuildService(
    store,
    async (actor, resource) => actor.userId === resource.createdBy
  ).build(scope, { agentId: agent.id, expectedDraftVersion: 1 });
  const admitted = await new AgentAdmissionService(
    store,
    new CandidateConfigurationService(store),
    async (actor, resource) => actor.userId === resource.createdBy
  ).requestAdmission(scope, { agentId: agent.id, candidateId: candidate.id });
  const { release } = await new AgentLifecycleService(store).publishRelease({
    tenantId: scope.tenantId,
    agentId: agent.id,
    revisionId: admitted.revision!.id,
    channel: 'stable',
    actor: scope.userId
  });
  const source = new AgentPublicationSource(catalog, store, {
    authorize: async (p, resource) => p.kind === 'account' && p.scope.userId === resource.createdBy,
    owner: async (creation) => creation.creator
  });
  const input = { principal, owner, release, visibility: 'owner' as const };
  await pool.query(
    "UPDATE agent_artifact_revisions SET native_bundle=native_bundle || ' ' WHERE id=$1",
    [artifact.id]
  );
  await expect(source.publish(input)).rejects.toThrow();
  await pool.query('UPDATE agent_artifact_revisions SET native_bundle=$2 WHERE id=$1', [
    artifact.id,
    artifact.nativeBundle
  ]);
  await pool.query(
    "UPDATE agent_candidates SET source_evidence=jsonb_set(source_evidence,'{draftVersion}','999'::jsonb) WHERE id=$1",
    [candidate.id]
  );
  await expect(source.publish(input)).rejects.toMatchObject({
    code: 'agent_source_evidence_invalid'
  });
  await pool.query('UPDATE agent_candidates SET source_evidence=$2::jsonb WHERE id=$1', [
    candidate.id,
    JSON.stringify(candidate.sourceEvidence)
  ]);
  await pool.query(
    "UPDATE agent_admission_decisions SET attestation='untrusted-operator-result' WHERE id=$1",
    [admitted.decision.id]
  );
  await expect(source.publish(input)).rejects.toMatchObject({ code: 'agent_approval_unverified' });
});
