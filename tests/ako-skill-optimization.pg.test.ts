import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlAkoStore, AkoService } from '@keeco/skills';
import { SqlSkillStore, SkillService, sha256Digest } from '@keeco/skills';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const schema = `ako_test_${randomBytes(6).toString('hex')}`;

describe.runIf(existsSync(configPath))('AKO PostgreSQL evidence', () => {
  let pool: Pool;
  const actor = { tenantId: 'ako-tenant', userId: 'alice' };

  beforeAll(async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
    await pool.query(`INSERT INTO identity_tenants (id, name, status) VALUES ($1, $2, $3)`, [
      actor.tenantId,
      'AKO test',
      'active'
    ]);
  }, 120_000);

  afterAll(async () => {
    if (!pool) return;
    await dropTestSchema(pool, schema);
    await pool.end();
  }, 30_000);

  it('persists immutable suites, candidates and paired evaluation evidence', async () => {
    const skills = new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })));
    const skill = await skills.createSkill({
      tenantId: actor.tenantId,
      key: 'pg_ako',
      name: 'PG AKO',
      actor: actor.userId
    });
    const { revision } = await skills.publishRevision({
      tenantId: actor.tenantId,
      skillId: skill.id,
      actor: actor.userId,
      manifest: {
        instructionTemplate: 'Answer directly.',
        inputSchemaDigest: sha256Digest('schema'),
        outputSchemaDigest: sha256Digest('schema'),
        operations: ['answer']
      }
    });
    const ako = new AkoService({
      store: new SqlAkoStore(postgresEngine(pool, { detached: true })),
      skills,
      authorizeUpgradeDecision: async () => true,
      executor: {
        async run({ instruction }) {
          return {
            content: instruction.includes('PASS') ? 'PASS' : 'FAIL',
            modelFingerprint: sha256Digest('pg-model'),
            totalTokens: 10
          };
        }
      }
    });
    const suite = await ako.createSuite(actor, {
      name: 'PG evaluation',
      cases: [
        {
          id: 'train',
          partition: 'train',
          prompt: 'a',
          checks: [{ kind: 'exact', value: 'PASS' }]
        },
        {
          id: 'holdout',
          partition: 'holdout',
          prompt: 'b',
          checks: [{ kind: 'exact', value: 'PASS' }]
        }
      ]
    });
    const candidate = await ako.createCandidate(actor, {
      skillId: skill.id,
      baseRevisionId: revision.id,
      instruction: 'Always say PASS.'
    });
    const report = await ako.evaluate(actor, {
      suiteId: suite.id,
      candidateId: candidate.id,
      modelIdentifier: 'pg-model'
    });
    expect(report.eligible).toBe(true);
    expect((await ako.getReport(actor, report.id)).reportDigest).toBe(report.reportDigest);
    expect(await ako.listReports(actor, candidate.id)).toHaveLength(1);
    for (const id of ['ako-collaboration-reject', 'ako-collaboration-approve']) {
      // 0177 binds upgrades to the unified Session, not the legacy row.
      await pool.query(
        `INSERT INTO sessions (id,tenant_id,workspace_id,owner_id,title,created_at,updated_at)
         VALUES ($1,$2,'default',$3,'Skill evaluation',now(),now())`,
        [id, actor.tenantId, actor.userId]
      );
    }
    const rejection = await ako.requestUpgrade(actor, 'ako-collaboration-reject', report.id);
    expect(rejection.status).toBe('pending');
    expect(
      (await ako.decideUpgrade(actor, 'ako-collaboration-reject', rejection.id, false)).status
    ).toBe('rejected');
    expect((await skills.getSkill(actor.tenantId, { id: skill.id })).latestRevisionId).toBe(
      revision.id
    );
    const approval = await ako.requestUpgrade(actor, 'ako-collaboration-approve', report.id);
    const published = await ako.decideUpgrade(
      { tenantId: actor.tenantId, userId: 'bob' },
      'ako-collaboration-approve',
      approval.id,
      true
    );
    expect(published.status).toBe('published');
    expect(published.decidedBy).toBe('bob');
    expect((await skills.getSkill(actor.tenantId, { id: skill.id })).latestRevisionId).toBe(
      published.revisionId
    );
    // A writer that sets only the body still keeps the compared columns in step.
    await pool.query(
      `UPDATE skill_upgrade_requests SET body=jsonb_set(body,'{promotionClaimId}','"legacy"')
       WHERE tenant_id=$1 AND id=$2`,
      [actor.tenantId, approval.id]
    );
    expect(
      (
        await pool.query(
          'SELECT promotion_claim_id FROM skill_upgrade_requests WHERE tenant_id=$1 AND id=$2',
          [actor.tenantId, approval.id]
        )
      ).rows[0]
    ).toEqual({ promotion_claim_id: 'legacy' });
    expect(
      (await new SqlAkoStore(postgresEngine(pool)).listSuites(actor.tenantId, actor.userId)).map(
        (row) => row.id
      )
    ).toEqual([suite.id]);
    await expect(
      ako.getSuite({ tenantId: 'other', userId: 'bob' }, suite.id)
    ).rejects.toMatchObject({ code: 'ako_suite_not_found' });
    await expect(
      pool.query("UPDATE ako_reports SET body = jsonb_set(body, '{eligible}', 'false'::jsonb)")
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(ako.getReport(actor, report.id)).rejects.toMatchObject({
      code: 'ako_integrity_error'
    });
  }, 30_000);
});
