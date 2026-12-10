import { testDocumentContent } from './helpers/document-content.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { Context } from '@keeco/cordis';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { SqlDocumentStore } from '@keeco/document';
import { composeExecutionWorker, createSessionAgentResolver } from '@keeco/execution-plane';
import { expect, it } from 'vitest';
import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'worker Session lanes expose the same installed-agent pins and document reader as API admission',
  async () => {
    const loaded = await loadConfig('.local/test-database.yaml');
    if (!loaded.database) throw new Error('PostgreSQL required');
    const schema = `session_worker_${randomUUID().replaceAll('-', '')}`;
    const database = { ...loaded.database, schema };
    const pool = createPool(database, () => {});
    const context = new Context();
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    try {
      await migrate(pool, 'migrations', schema);
      const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      });
      const lifecycle = new AgentLifecycleService(store);
      const authoring = new AgentAuthoringService(store);
      const agentIds: string[] = [];
      for (const key of ['planner', 'reviewer']) {
        const { agent } = await authoring.createAgent({
          tenantId: 'tenant',
          actor: 'owner',
          name: key,
          spec: {
            apiVersion: 'agent.tlaic.io/v1alpha1',
            kind: 'Agent',
            metadata: { key, name: key },
            instructions: { system: 'Respond to the Session input.' },
            graph: { nodes: [], controlEdges: [] },
            triggerContract: { triggers: [{ id: 'session', kind: 'conversation' }] }
          }
        });
        const { candidate } = await lifecycle.createCandidate({
          tenantId: 'tenant',
          agentId: agent.id,
          requiredSuites: ['smoke'],
          actor: 'owner'
        });
        const { revision } = await recordApprovalFixture(store, lifecycle, {
          tenantId: 'tenant',
          candidateId: candidate.id,
          outcome: 'approved',
          evidenceSetDigest: `sha256:${'e'.repeat(64)}`,
          waiverSetDigest: `sha256:${'0'.repeat(64)}`,
          policyRevision: 'fixture',
          attestationKeyId: 'fixture',
          attestation: 'ATTESTED-BY-FIXTURE',
          actor: 'owner'
        });
        if (!revision) throw new Error('Revision required');
        const { release } = await lifecycle.publishRelease({
          tenantId: 'tenant',
          agentId: agent.id,
          revisionId: revision.id,
          channel: 'stable',
          releaseNotes: '',
          actor: 'owner'
        });
        await lifecycle.install({
          tenantId: 'tenant',
          agentId: agent.id,
          releaseId: release.id,
          actor: 'owner'
        });
        agentIds.push(agent.id);
      }
      const apiResolve = createSessionAgentResolver(lifecycle);
      const expected = await Promise.all(agentIds.map((id) => apiResolve('tenant', id)));
      let checked = false;
      worker = await composeExecutionWorker({
        context,
        pool,
        config: { ...loaded, database, artifacts: null },
        afterRunPass: async (lane) => {
          expect(lane.resolveAgent).toBeDefined();
          expect(await Promise.all(agentIds.map((id) => lane.resolveAgent!('tenant', id)))).toEqual(
            expected
          );
          await expect(lane.resolveAgent!('other-tenant', agentIds[0]!)).rejects.toThrow();
          const actor = { tenantId: 'tenant', userId: 'owner' };
          const apiFailure = await new SqlDocumentStore(
            postgresEngine(pool),
            testDocumentContent(pool)
          )
            .readDocument(actor, 'missing-document', 0)
            .catch((error: unknown) => error);
          await expect(
            lane.documents.readDocument(actor, 'missing-document', 0)
          ).rejects.toMatchObject({ code: (apiFailure as { code: string }).code });
          checked = true;
        }
      });
      await worker.runOnce();
      expect(checked).toBe(true);
    } finally {
      await worker?.close();
      await context.fiber.dispose();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }
);
