import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlModelCatalogStore } from '@keeco/model-gateway';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('Model service pins over the PostgreSQL migrations', () => {
  const schema = `model_service_pins_${randomBytes(8).toString('hex')}`;
  let pool: Pool | undefined;

  beforeAll(async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });

  it('pins connections saved before registrations and records the digest of earlier pins', async () => {
    const db = pool!;
    const tenantId = newEntityId();
    await db.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Model service pins','organization','active')",
      [tenantId]
    );
    const store = new SqlModelCatalogStore(postgresEngine(db, { detached: true }));
    const connection = (id: string, baseUrl: string) =>
      store.createProvider({
        id,
        tenantId,
        providerKey: id,
        name: id,
        baseUrl,
        modelService: null,
        credentialRef: 'sealed',
        rpmLimit: null,
        tpmLimit: null,
        spendLimitMicros: null,
        status: 'active',
        ownerUserId: null
      });
    const [legacy, earlier, custom] = [newEntityId(), newEntityId(), newEntityId()];
    await connection(legacy, 'https://api.deepseek.com/v1');
    await connection(earlier, 'https://api.openai.com/v1');
    await connection(custom, 'https://llm.internal.example/v1');
    await db.query(
      `UPDATE model_providers SET model_service_pinned=false, model_service_id=NULL,
         model_service_endpoint=NULL, model_service_version=NULL WHERE id=$1`,
      [legacy]
    );
    await db.query(
      `UPDATE model_providers SET model_service_id='Model/keeco/openai',
         model_service_endpoint='openai', model_service_version='0.0.1' WHERE id=$1`,
      [earlier]
    );

    await store.pinModelServiceRegistrations();
    await store.pinModelServiceRegistrations();

    expect((await store.getProvider(tenantId, legacy))?.modelService).toEqual({
      id: 'Model/keeco/deepseek',
      endpoint: 'deepseek',
      version: expect.any(String),
      digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
    expect((await store.getProvider(tenantId, earlier))?.modelService).toEqual({
      id: 'Model/keeco/openai',
      endpoint: 'openai',
      version: '0.0.1',
      digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
    expect((await store.getProvider(tenantId, custom))?.modelService).toBeNull();
  });
});
