import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresIsolatedEngine, postgresEngine } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { SqlAgentPlatformStore } from '@keeco/agent-platform';
import { SqlCreatorStore } from '@keeco/creator-runtime';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import {
  nativeDerivationContract,
  creatorDerivationContract
} from './helpers/agent-derivation-entrypoints.js';

describe.skipIf(!existsSync('.local/test-database.yaml'))(
  'derived entrypoints in isolated PostgreSQL',
  () => {
    async function world() {
      const config = await loadConfig('.local/test-database.yaml');
      if (!config.database) throw new Error('Isolated database required');
      const schema = `derivation_entry_${randomBytes(6).toString('hex')}`;
      const database = boundedTestDatabase(config.database, schema);
      const pool = createPool(database, () => {}),
        reader = createPool(database, () => {});
      await migrate(pool, resolve('migrations'), schema);
      return {
        pool,
        reader,
        async close() {
          await reader.end();
          await dropTestSchema(pool, schema);
          await pool.end();
        }
      };
    }
    it.each([false, true])(
      'binds known source to actual tool dispatch (legacy=%s)',
      async (legacy) => {
        const w = await world();
        try {
          const result = await nativeDerivationContract(
            new PgRunStore(w.pool),
            new PgRunLedgerPort(w.pool),
            new SqlAgentPlatformStore(postgresEngine(w.pool, { detached: true }), {
              personalDataOwner: 'accountId'
            }),
            legacy
          );
          expect(
            (
              await new SqlAgentPlatformStore(postgresEngine(w.reader, { detached: true }), {
                personalDataOwner: 'accountId'
              }).getDraft(result.tenantId, result.agentId)
            )?.sourceEvidence?.derivations?.[0]?.candidateId
          ).toBe(result.source.id);
        } finally {
          await w.close();
        }
      }
    );
    it('persists Creator source and verifies current subject independently from historical origin', async () => {
      const w = await world();
      try {
        const result = await creatorDerivationContract(
          new SqlCreatorStore(postgresIsolatedEngine(w.pool)),
          new SqlAgentPlatformStore(postgresEngine(w.pool, { detached: true }), {
            personalDataOwner: 'accountId'
          })
        );
        expect(
          (
            await new SqlAgentPlatformStore(postgresEngine(w.reader, { detached: true }), {
              personalDataOwner: 'accountId'
            }).getDraft(result.actor.tenantId, result.agentId)
          )?.sourceEvidence?.derivations?.[0]?.candidateId
        ).toBe(result.source.id);
        expect(
          (
            await new SqlCreatorStore(postgresIsolatedEngine(w.reader)).get(
              result.actor,
              result.jobId
            )
          )?.artifacts[0]?.content?.['sourceCandidate']
        ).toEqual(result.source);
      } finally {
        await w.close();
      }
    });
  }
);
