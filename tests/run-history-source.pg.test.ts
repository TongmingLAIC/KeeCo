import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore, runHistorySource } from '@keeco/agent-runtime';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
it.skipIf(!existsSync(configPath))(
  'PG history source matches the full Run projection and rereads sealed content',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing test database');
    const schema = `history_source_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const f = await evidenceFixture(),
        store = new PgRunStore(pool);
      const input = {
        ...f.run.input,
        prompt: 'EXCLUDED'.repeat(10000),
        tools: [],
        history: { large: 'EXCLUDED'.repeat(10000) }
      };
      const binding = { ...f.run.binding, model: { unused: 'EXCLUDED'.repeat(10000) } };
      await pool.query(
        `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at)
      VALUES ('current','tenant','workspace','test','key','digest','running',$1,$2,'{}','{}',1,'null',$3,now(),now())`,
        [input, binding, { large: 'EXCLUDED'.repeat(10000) }]
      );
      const full = (await store.getRun('current'))!,
        source = (await store.getHistorySource('current'))!;
      expect(source).toEqual(runHistorySource(full));
      expect(source.input.sessionContext).toEqual(f.run.input.sessionContext);
      expect(JSON.stringify(source)).not.toContain('EXCLUDED');
      expect(Buffer.byteLength(JSON.stringify(source))).toBeLessThan(
        Buffer.byteLength(JSON.stringify(full)) / 5
      );
      await pool.query(
        "UPDATE agent_runs SET input=jsonb_set(input,'{sessionContext,sections}', $1::jsonb) WHERE id='current'",
        [JSON.stringify([{ ...f.section, text: 'new source' }])]
      );
      const fresh = (await store.getHistorySource('current'))!;
      expect(fresh.input.sessionContext!.digest).toBe(source.input.sessionContext!.digest);
      expect(fresh.input.sessionContext!.sections[0]!.text).toBe('new source');
      await pool.query("UPDATE agent_runs SET binding=NULL,input='{}' WHERE id='current'");
      expect(await store.getHistorySource('current')).toEqual({
        id: 'current',
        tenantId: 'tenant',
        workspaceId: 'workspace',
        input: {},
        binding: null
      });
      expect(await store.getHistorySource('missing')).toBeNull();
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60_000
);
