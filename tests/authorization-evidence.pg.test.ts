import { postgresTransactionEngine, postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { AuthorizationPortService, SqlAuthorizationAuditStore } from '@keeco/identity';
import type { Decision } from '@keeco/contracts';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { evidenceFixture } from './helpers/authorization-evidence.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;
test('reconstructs isolated PG decision evidence and joins the owning transaction without partial commits', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated test database required');
  const schema = `authorization_evidence_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
  const readerPool = createPool(database, () => {});
  const ctx = new Context();
  try {
    await migrate(pool, resolve('migrations'), schema);
    const f = evidenceFixture();
    const store = new SqlAuthorizationAuditStore(postgresEngine(pool));
    const service = new AuthorizationPortService(ctx, {
      hostAuthority: 'account',
      auditRequired: true,
      auditSink: (entry) => store.append(entry)
    });
    let refused = false;
    service.evaluator(f.request.resource.type, {
      authority: 'account',
      evidenceRequired: true,
      evaluate: async (input): Promise<Decision> =>
        refused
          ? {
              effect: 'deny',
              decisionId: newEntityId(),
              reason: 'license_revoked',
              evidence: f.evidenceFor(input)
            }
          : f.allow(input)
    });
    const allowed = await service.authorize(f.request);
    expect(allowed.effect).toBe('allow');
    refused = true;
    const denied = await service.authorize(f.request);
    expect(denied.effect).toBe('deny');
    const reader = new SqlAuthorizationAuditStore(postgresEngine(readerPool));
    for (const decision of [allowed, denied]) {
      expect(await reader.readDecision(f.scope, decision.decisionId)).toMatchObject({
        effect: decision.effect,
        evidence: f.evidenceFor(),
        policyVersion: 'publication/1',
        evidenceStatus: 'recorded'
      });
      expect(
        await reader.readDecision({ ...f.scope, userId: newEntityId() }, decision.decisionId)
      ).toBeNull();
      expect(
        await reader.readDecision({ ...f.scope, tenantId: newEntityId() }, decision.decisionId)
      ).toBeNull();
    }
    await pool.query('CREATE TABLE domain_change (id TEXT PRIMARY KEY)');
    const transaction = await pool.connect();
    const entry = { ...service.auditLog()[0]!, decisionId: newEntityId() };
    try {
      await transaction.query('BEGIN');
      const audit = new SqlAuthorizationAuditStore(postgresTransactionEngine(transaction));
      await transaction.query('INSERT INTO domain_change VALUES ($1)', [newEntityId()]);
      await audit.append(entry);
      expect(await reader.readDecision(f.scope, entry.decisionId)).toBeNull();
      await expect(audit.append(entry)).rejects.toThrow();
      await transaction.query('ROLLBACK');
      expect((await readerPool.query('SELECT * FROM domain_change')).rows).toEqual([]);
      expect(await reader.readDecision(f.scope, entry.decisionId)).toBeNull();
      await transaction.query('BEGIN');
      await transaction.query('INSERT INTO domain_change VALUES ($1)', [newEntityId()]);
      await audit.append(entry);
      await transaction.query('COMMIT');
      expect(await reader.readDecision(f.scope, entry.decisionId)).toMatchObject({
        evidenceStatus: 'recorded'
      });
    } finally {
      await transaction.query('ROLLBACK');
      transaction.release();
    }
    const legacyId = newEntityId();
    await store.append({
      ...entry,
      decisionId: legacyId,
      evidence: null,
      evidenceStatus: 'legacy-incomplete'
    });
    await pool.query(
      "UPDATE authorization_decisions SET payload=payload-'evidence'-'evidenceStatus' WHERE id=$1",
      [legacyId]
    );
    expect(await reader.readDecision(f.scope, legacyId)).toMatchObject({
      evidence: null,
      evidenceStatus: 'legacy-incomplete'
    });
  } finally {
    await ctx.fiber.dispose();
    await readerPool.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 60_000);
