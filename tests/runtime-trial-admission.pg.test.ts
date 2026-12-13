import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import {
  acquireRuntimeAdmission,
  assertTrialEntrypoint,
  assertTrialSchema,
  createPool,
  migrate
} from '@keeco/storage';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of close.splice(0).reverse()) await fn();
});
describe('trial configuration admission', () => {
  it('keeps local harness packages while using shared S3 artifact bytes', () => {
    const artifacts = {
      directory: '/var/lib/keeco/local-packages',
      s3: {
        endpoint: 'http://object-store:9000',
        bucket: 'shared-artifacts',
        accessKeyId: 'test-access',
        secretAccessKey: 'test-secret'
      }
    };
    const config = configSchema.parse({ artifacts });
    expect(config.artifacts?.directory).toBe(artifacts.directory);
    expect(config.artifacts?.s3?.bucket).toBe('shared-artifacts');
    expect(() => configSchema.parse({ artifacts: {} })).toThrow();
  });
  it('refuses missing persistence, parallel attempts and independent execution entrypoints', () => {
    const base = { runtime: { deploymentMode: 'single-process-trial', maxConcurrentAttempts: 1 } };
    expect(() => assertTrialEntrypoint(configSchema.parse(base), 'api')).toThrow(
      'trial_configuration_invalid'
    );
    const c = configSchema.parse({
      ...base,
      database: { connectionString: 'postgres://u:p@localhost/db' },
      artifacts: { directory: '/tmp/trial-assets' }
    });
    expect(() => assertTrialEntrypoint(c, 'api')).not.toThrow();
    expect(() => assertTrialEntrypoint(c, 'worker')).toThrow('trial_api_only');
    expect(() => assertTrialEntrypoint(c, 'acp')).toThrow('trial_api_only');
    expect(() =>
      assertTrialEntrypoint({ ...c, runtime: { ...c.runtime, maxConcurrentAttempts: 2 } }, 'api')
    ).toThrow('trial_configuration_invalid');
  });
});
const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
suite('trial deployment guard on PostgreSQL (bounded startup checks)', () => {
  async function database() {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Test PostgreSQL required');
    return { ...config.database, schema: `trial_${randomBytes(8).toString('hex')}` };
  }
  it('trial owner excludes another API, standard workers and migration until release', async () => {
    const db = await database();
    const owner = await acquireRuntimeAdmission(db, true, () => {
      throw new Error('unexpected loss');
    });
    close.push(() => owner.release());
    await expect(acquireRuntimeAdmission(db, true, () => {})).rejects.toThrow(
      'runtime_owner_present'
    );
    await expect(acquireRuntimeAdmission(db, false, () => {})).rejects.toThrow(
      'runtime_owner_present'
    );
    await owner.release();
    const next = await acquireRuntimeAdmission(db, true, () => {});
    close.push(() => next.release());
  });
  it('standard owners coexist but block trial cutover; normal shutdown does not report loss', async () => {
    const db = await database();
    let lost = 0;
    const a = await acquireRuntimeAdmission(db, false, () => {
      lost += 1;
    });
    close.push(() => a.release());
    const b = await acquireRuntimeAdmission(db, false, () => {
      lost += 1;
    });
    close.push(() => b.release());
    await expect(acquireRuntimeAdmission(db, true, () => {})).rejects.toThrow(
      'runtime_owner_present'
    );
    await a.release();
    await b.release();
    expect(lost).toBe(0);
  });
  it('requires retired-writer guards and durable question recovery before admission', async () => {
    const db = await database();
    const pool = createPool(db, () => {});
    close.push(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${db.schema}" CASCADE`);
      await pool.end();
    });
    await migrate(pool, 'migrations', db.schema, { throughVersion: '0160' });
    await expect(assertTrialSchema(db)).rejects.toThrow('trial_migration_required');
    await migrate(pool, 'migrations', db.schema, { throughVersion: '0166' });
    await expect(assertTrialSchema(db)).rejects.toThrow('trial_migration_required');
    await migrate(pool, 'migrations', db.schema, { throughVersion: '0179' });
    await expect(assertTrialSchema(db)).rejects.toThrow('trial_migration_required');
    await migrate(pool, 'migrations', db.schema, { throughVersion: '0180' });
    await expect(assertTrialSchema(db)).rejects.toThrow('trial_migration_required');
    await migrate(pool, 'migrations', db.schema, { throughVersion: '0181' });
    await expect(assertTrialSchema(db)).rejects.toThrow('trial_migration_required');
    await migrate(pool, 'migrations', db.schema, { throughVersion: '0182' });
    await expect(assertTrialSchema(db)).rejects.toThrow('trial_migration_required');
    await migrateTestSchema(pool, db.schema);
    await expect(assertTrialSchema(db)).resolves.toBeUndefined();
  });
});
