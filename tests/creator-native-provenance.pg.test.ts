import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresIsolatedEngine, postgresEngine } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { SqlAgentPlatformStore } from '@keeco/agent-platform';
import { SqlCreatorStore } from '@keeco/creator-runtime';
import { pgSessionStore } from '@keeco/session';
import { createCreatorNativeTools, creatorCreationArgumentsSchema } from '@keeco/plugins/authoring';
import {
  createCreatorNativeProvenanceReader,
  createRunPrincipalReader
} from '@keeco/execution-plane';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { seedToolCreationDispatch } from './helpers/agent-creation-provenance.js';
import { creatorNativeHost } from './helpers/creator-native-host.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;
test('PG native Creator records the full origin across pools and obeys actual Session revocation', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated database required');
  const schema = `creator_native_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {}),
    reader = createPool(database, () => {});
  try {
    await migrate(pool, resolve('migrations'), schema);
    for (const legacy of [false, true]) {
      const f = await seedToolCreationDispatch(new PgRunStore(pool), new PgRunLedgerPort(pool), {
        legacy,
        runtimeCallIds: true,
        capability: 'agent_creator_create',
        schema: creatorCreationArgumentsSchema,
        args: {
          requestKey: 'native-creator',
          input: {
            name: 'PG Creator',
            description: 'Private draft',
            instruction: 'Keep private',
            examples: [{ input: 'Hello', expectation: 'Hello' }]
          }
        }
      });
      const sessions = pgSessionStore(pool);
      const sessionId = newEntityId();
      await sessions.createSession({
        sessionId,
        tenantId: f.run.tenantId,
        workspaceId: f.run.workspaceId,
        ownerType: 'human',
        ownerId: f.principal.subject.id,
        title: 'Creator origin',
        now: new Date()
      });
      await sessions.bindRun(
        { tenantId: f.run.tenantId },
        { sessionId, runId: f.run.id, runRole: 'root', stopEpoch: 0 },
        new Date()
      );
      const runs = new PgRunStore(reader);
      const run = (await runs.getRun(f.run.id))!;
      expect(await runs.revalidateSessionRun(run.id, sessionId)).toEqual({ ok: true });
      expect(await runs.revalidateSessionRun(run.id, newEntityId())).toMatchObject({
        ok: false,
        reason: 'session_binding_mismatch'
      });
      const host = creatorNativeHost(
        new SqlCreatorStore(postgresIsolatedEngine(pool)),
        new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        })
      );
      const creation = createCreatorNativeProvenanceReader({
        store: runs,
        principalOf: createRunPrincipalReader({
          store: runs,
          hostAuthority: 'account',
          proofActive: async () => true
        })
      });
      const tool = createCreatorNativeTools({ ...host, creation }, ['agent-creator']).find(
        (entry) => entry.id === f.capability
      )!;
      await tool.run(f.args, run, undefined, f.dispatch);
      const actor = { tenantId: run.tenantId, userId: f.principal.subject.id, sessionId };
      const jobs = new SqlCreatorStore(postgresIsolatedEngine(reader)),
        agents = new SqlAgentPlatformStore(postgresEngine(reader, { detached: true }), {
          personalDataOwner: 'accountId'
        });
      const [job] = await jobs.list(actor),
        [agent] = await agents.listAgents(actor.tenantId);
      expect(job?.state).toBe('draft');
      expect(job?.creation?.source).toMatchObject({
        kind: legacy ? 'ledger-tool' : 'native-tool',
        runId: run.id,
        callId: f.native?.reference.callId ?? f.dispatch.callId
      });
      expect(await agents.getCreationEvidence(actor.tenantId, agent!.id)).toMatchObject({
        schemaVersion: 3,
        source: { jobId: job!.id, creationDigest: job!.creation!.contentDigest }
      });
      await pool.query("UPDATE session_memberships SET status='removed' WHERE session_id=$1", [
        sessionId
      ]);
      await expect(tool.run(f.args, run, undefined, f.dispatch)).rejects.toThrow(
        'creator_creation_execution_unverifiable'
      );
      expect(await jobs.list(actor)).toHaveLength(1);
      expect(await agents.listAgents(actor.tenantId)).toHaveLength(1);
    }
  } finally {
    await reader.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 60_000);
