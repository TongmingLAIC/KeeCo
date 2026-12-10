import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { creatorDigest, type CreatorDomain } from '@keeco/creator-runtime';
import { MonthlyBudgetService } from '../packages/usage/src/monthly-budget.js';
import {
  createCreatorCandidateTests,
  SqlCreatorTestLedger
} from '../packages/execution-plane/src/creator-candidate-tests.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'retries failed candidate execution with fresh billed requests and replays completed evidence',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    const schema = `creator_retry_${randomBytes(8).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(config.database!, schema), () => {});
    try {
      await migrate(pool, resolve('migrations'), schema);
      const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind) VALUES ($1,'Retry','personal')",
        [actor.tenantId]
      );
      await pool.query(
        `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
        VALUES ($1,$2,'retry@example.test','Retry','active','[]','!',now(),now())`,
        [actor.userId, actor.tenantId]
      );
      const accountId = newEntityId();
      await pool.query('INSERT INTO identity_accounts(id,owner_user_id) VALUES($1,$2)', [
        accountId,
        actor.userId
      ]);
      await pool.query(
        'INSERT INTO identity_account_memberships(account_id,user_id,tenant_id) VALUES($1,$2,$3)',
        [accountId, actor.userId, actor.tenantId]
      );
      await pool.query(
        `INSERT INTO tenant_quotas(tenant_id,monthly_token_limit,monthly_cost_limit,member_monthly_token_limit,member_monthly_cost_limit)
        VALUES ($1,10000,100,10000,100)`,
        [actor.tenantId]
      );
      const monthly = new MonthlyBudgetService(pool);
      const snapshot = {
        instruction: 'Return OK.',
        model: { identifier: newEntityId(), revisionDigest: creatorDigest('model') }
      };
      const input: Parameters<CreatorDomain['test']>[0] = {
        actor,
        candidate: {
          id: newEntityId(),
          digest: creatorDigest(snapshot),
          snapshot,
          draft: {
            kind: 'skill',
            entityId: newEntityId(),
            name: 'Retry',
            summary: 'Retry',
            version: 1,
            digest: creatorDigest('draft')
          }
        },
        examples: [{ input: 'Return OK', expectation: 'OK' }],
        dependencies: [],
        operationKey: 'same-content'
      };
      let fail = true;
      const requests: string[] = [];
      const makeTest = () =>
        createCreatorCandidateTests({
          ledger: new SqlCreatorTestLedger(postgresIsolatedEngine(pool)),
          authorize: async () => {},
          readPublishedSkill: async () => '',
          async model(request) {
            requests.push(request.auditRequestId);
            await monthly.reserve({
              tenantId: actor.tenantId,
              userId: actor.userId,
              requestId: request.auditRequestId,
              currency: 'CNY',
              estimatedTokens: 1n,
              estimatedCost: '0'
            });
            if (fail) throw new Error('simulated provider timeout after reservation');
            return request.auditRequestId.endsWith(':evaluate')
              ? '{"passed":true,"detail":"OK"}'
              : 'OK';
          }
        });
      await expect(makeTest()(input)).rejects.toThrow('simulated provider timeout');
      const before = (await pool.query('SELECT id,evidence FROM session_creation_tests')).rows[0];
      expect(before.evidence).toBeNull();
      fail = false;
      const passed = await makeTest()({
        ...input,
        candidate: { ...input.candidate, id: newEntityId() }
      });
      expect(passed.passed).toBe(true);
      expect(passed.executionId).toBe(before.id);
      expect(new Set(requests).size).toBe(3);
      expect(await makeTest()(input)).toEqual(passed);
      expect(requests).toHaveLength(3);
      expect(
        (await pool.query('SELECT count(*)::int AS count FROM monthly_quota_reservations')).rows[0]
          .count
      ).toBe(3);
      expect(
        (await pool.query('SELECT count(*)::int AS count FROM session_creation_tests')).rows[0]
          .count
      ).toBe(1);
    } finally {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  },
  30000
);
