import type { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations, sqliteEngine } from '@keeco/storage/driver';
import { SqlAkoStore } from '@keeco/plugins/skills';

/** A SQLite host creates the AKO schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteAkoStore(db: SqliteDatabase): Promise<SqlAkoStore> {
  await applyDomainMigrations(db, 'ako', [
    {
      version: 1,
      statements: [
        {
          sql: 'CREATE TABLE ako_records(tenant_id TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),PRIMARY KEY(tenant_id,id,kind))'
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          // Each record keeps its body; the columns take the values it records.
          script: true,
          sql: `CREATE TABLE ako_suites(tenant_id TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),created_at TEXT NOT NULL,created_by TEXT,PRIMARY KEY(tenant_id,id));
      CREATE INDEX ako_suites_creator ON ako_suites(tenant_id,created_by,created_at);
      CREATE TABLE ako_candidates(tenant_id TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,id));
      CREATE TABLE ako_reports(tenant_id TEXT NOT NULL,id TEXT NOT NULL,candidate_id TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,id));
      CREATE INDEX ako_reports_candidate ON ako_reports(tenant_id,candidate_id,created_at);
      CREATE TABLE skill_upgrade_requests(tenant_id TEXT NOT NULL,id TEXT NOT NULL,session_id TEXT,requested_by TEXT NOT NULL,report_id TEXT NOT NULL,status TEXT NOT NULL,promotion_lease_until TEXT,promotion_claim_id TEXT,body TEXT NOT NULL CHECK(json_valid(body)),created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,id));
      INSERT INTO ako_suites SELECT tenant_id,id,body,COALESCE(json_extract(body,'$.createdAt'),''),json_extract(body,'$.createdBy') FROM ako_records WHERE kind='suite';
      INSERT INTO ako_candidates SELECT tenant_id,id,body,COALESCE(json_extract(body,'$.createdAt'),'') FROM ako_records WHERE kind='candidate';
      INSERT INTO ako_reports SELECT tenant_id,id,COALESCE(json_extract(body,'$.candidateId'),''),body,COALESCE(json_extract(body,'$.createdAt'),'') FROM ako_records WHERE kind='report';
      INSERT INTO skill_upgrade_requests SELECT tenant_id,id,json_extract(body,'$.sessionId'),COALESCE(json_extract(body,'$.requestedBy'),''),COALESCE(json_extract(body,'$.reportId'),''),COALESCE(json_extract(body,'$.status'),''),json_extract(body,'$.promotionLeaseUntil'),json_extract(body,'$.promotionClaimId'),body,COALESCE(json_extract(body,'$.createdAt'),'') FROM ako_records WHERE kind='upgrade';
      DROP TABLE ako_records;`
        }
      ]
    }
  ]);
  return new SqlAkoStore(sqliteEngine(db));
}
