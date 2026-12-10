import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresIsolatedEngine, postgresEngine } from '@keeco/storage';
import { SqlCreatorStore, captureCreatorCreation } from '@keeco/creator-runtime';
import { SqlAgentPlatformStore } from '@keeco/agent-platform';
import { creatorAgentOriginContract } from './helpers/creator-agent-origin.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import {
  creatorEvidenceJob,
  creatorEvidenceContext,
  creatorEvidenceStoreContract
} from './helpers/creator-creation-evidence.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;
test('PG commits Creator origin with its job, preserves it across pools and refuses corrupt reads', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated database required');
  const schema = `creator_origin_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {}),
    reader = createPool(database, () => {});
  try {
    await migrate(pool, resolve('migrations'), schema);
    const first = new SqlCreatorStore(postgresIsolatedEngine(pool)),
      second = new SqlCreatorStore(postgresIsolatedEngine(reader));
    const linked = await creatorAgentOriginContract(
      first,
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    );
    expect((await second.get(linked.job, linked.job.id))?.creation).toEqual(linked.job.creation);
    expect(
      await new SqlAgentPlatformStore(postgresEngine(reader, { detached: true }), {
        personalDataOwner: 'accountId'
      }).getCreationEvidence(linked.job.tenantId, linked.agent.id)
    ).toEqual(linked.root);
    const { job, original } = await creatorEvidenceStoreContract(first, second);
    await pool.query(
      "CREATE FUNCTION refuse_creator_origin() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected origin failure'; END $$"
    );
    await pool.query(
      'CREATE TRIGGER refuse_creator_origin BEFORE INSERT ON session_creations FOR EACH ROW EXECUTE FUNCTION refuse_creator_origin()'
    );
    const failed = creatorEvidenceJob();
    failed.creation = await captureCreatorCreation(failed, creatorEvidenceContext(failed));
    await expect(first.create(failed)).rejects.toThrow('injected origin failure');
    expect(await second.get(failed, failed.id)).toBeNull();
    await pool.query('DROP TRIGGER refuse_creator_origin ON session_creations');
    expect((await second.get(job, job.id))?.creation).toEqual(original);
    await pool.query(
      "UPDATE session_creations SET body=jsonb_set(body,'{creation,contentDigest}',to_jsonb($2::text)) WHERE id=$1",
      [job.id, 'sha256:' + '0'.repeat(64)]
    );
    await expect(second.get(job, job.id)).rejects.toThrow('creator_creation_evidence_invalid');
    await expect(second.list(job)).rejects.toThrow('creator_creation_evidence_invalid');
  } finally {
    await reader.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 60_000);
