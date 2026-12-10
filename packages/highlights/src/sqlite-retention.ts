import type { SessionSqliteDatabase } from '@keeco/session';
import {
  memoryWithdrawalRule,
  withdrawnHighlightContent,
  withdrawnHighlightText
} from './retention.js';

const memorySource = (facts: string) => `json_extract(${facts},'$.source.kind')='memory_record'`;
const sourceId = (facts: string) => `json_extract(${facts},'$.source.id')`;
const revision = (facts: string) => `json_extract(${facts},'$.occurrence.revision')`;
const itemSource = (facts: string) =>
  `json_extract(${facts},'$.source.kind') IN ('session_item','artifact_version')`;

// json_patch removes null-valued keys. json_set keeps the public nullable fields and
// the legacy snapshot shape intact. All paths/values below come from the domain mask.
function scrub(
  where: (facts: string) => string,
  tables = ['highlights', 'host_highlight_facts_backup']
) {
  const fields = Object.entries({
    ...withdrawnHighlightContent('来源已不可用'),
    'source.available': false,
    'source.locator': null,
    redacted: true
  }).map(([key, value]) => `'$.${key}',json('${JSON.stringify(value).replaceAll("'", "''")}')`);
  const set = `facts=json_set(facts,${fields.join(',')},'$.revision',COALESCE(json_extract(facts,'$.revision'),0)+1)`;
  return tables
    .map(
      (table) =>
        `UPDATE ${table} SET ${set} WHERE COALESCE(json_extract(facts,'$.redacted'),0)=0 AND (${where(table + '.facts')});`
    )
    .join('\n');
}

export const itemRetentionMigration = [
  {
    script: true,
    sql: `
    CREATE TRIGGER highlights_withdraw_item BEFORE DELETE ON session_items BEGIN
      ${scrub(
        (facts) => `(${itemSource(facts)} AND ${sourceId(facts)}=OLD.id) OR EXISTS (
        SELECT 1 FROM json_each(${facts},'$.evidence') evidence WHERE evidence.value->>'itemId'=OLD.id)`
      )}
    END;
    ${scrub(
      (
        facts
      ) => `(${itemSource(facts)} AND NOT EXISTS (SELECT 1 FROM session_items i WHERE i.id=${sourceId(facts)}))
      OR EXISTS (SELECT 1 FROM json_each(${facts},'$.evidence') evidence
        WHERE NOT EXISTS (SELECT 1 FROM session_items i WHERE i.id=evidence.value->>'itemId'))`
    )}
  `
  }
];

const itemColumnsSource = `source_kind IN ('session_item','artifact_version')`;

/** Withdraws column rows matching `where`, and the legacy JSON backup by its own predicate. */
function scrubColumns(where: string, backup: (facts: string) => string) {
  const { title } = withdrawnHighlightText('来源已不可用');
  return `UPDATE highlights SET title='${title}',note=NULL,excerpt=NULL,reason=NULL,occurrence='{}',
      source_locator=NULL,redacted=1,revision=revision+1 WHERE NOT redacted AND (${where});
    ${scrub(backup, ['host_highlight_facts_backup'])}`;
}

/** Replaces the facts-based item trigger once the rows have columns. */
export const itemColumnsRetention = `
    CREATE TRIGGER highlights_withdraw_item BEFORE DELETE ON session_items BEGIN
      ${scrubColumns(
        `(${itemColumnsSource} AND source_id=OLD.id) OR EXISTS (SELECT 1 FROM highlight_evidence_items e
        WHERE e.highlight_id=highlights.id AND e.item_id=OLD.id)`,
        (facts) => `(${itemSource(facts)} AND ${sourceId(facts)}=OLD.id) OR EXISTS (
        SELECT 1 FROM json_each(${facts},'$.evidence') evidence WHERE evidence.value->>'itemId'=OLD.id)`
      )}
    END;`;

// An unchanged body or a change that contains the complete old body preserves its highlights.
function memoryWithdrawn(oldBody: string, newBody: string, deleted: string) {
  return `(WITH content_change AS (SELECT
    COALESCE(${deleted},0) AS deleted,
    ${oldBody} IS ${newBody} AS unchanged,
    ${oldBody} IS NOT NULL AND instr(COALESCE(${newBody},''),${oldBody})>0 AS contains_old)
    ${memoryWithdrawalRule})`;
}
const versionBody = (version: string) => `json_extract(${version}.data,'$.body')`;

/** A mark survives only while every revision since the marked one kept its text. */
function memoryRetained(record: string, marked: string) {
  return `EXISTS (
      SELECT 1 FROM memory_records r WHERE r.id=${record} AND NOT r.deleted
      AND (${marked}=r.revision OR (
        ${marked}<r.revision AND
        (SELECT count(*) FROM memory_versions v WHERE v.record_id=r.id AND v.revision BETWEEN ${marked} AND r.revision)=r.revision-${marked}+1
        AND NOT EXISTS (SELECT 1 FROM memory_versions v LEFT JOIN memory_versions prior
          ON prior.record_id=v.record_id AND prior.revision=v.revision-1
          WHERE v.record_id=r.id AND v.revision BETWEEN ${marked} AND r.revision
          AND (v.erased OR (v.revision>${marked} AND ${memoryWithdrawn(versionBody('prior'), versionBody('v'), "json_extract(v.data,'$.deleted')")})))
      )))`;
}
const markedRevision = `COALESCE(json_extract(occurrence,'$.revision'),json_extract(source_locator,'$.revision'))`;
const memoryColumnsSource = `source_kind='memory_record'`;

const memoryRetentionMigration = [
  { sql: 'DROP TRIGGER IF EXISTS highlights_withdraw_memory_update' },
  { sql: 'DROP TRIGGER IF EXISTS highlights_withdraw_memory_delete' },
  {
    script: true,
    sql: `
    CREATE TRIGGER highlights_withdraw_memory_update BEFORE UPDATE OF body,deleted ON memory_records
    WHEN ${memoryWithdrawn('OLD.body', 'NEW.body', 'NEW.deleted')} BEGIN
      ${scrubColumns(
        `${memoryColumnsSource} AND source_id=OLD.id`,
        (facts) => `${memorySource(facts)} AND ${sourceId(facts)}=OLD.id`
      )}
    END;
    CREATE TRIGGER highlights_withdraw_memory_delete BEFORE DELETE ON memory_records BEGIN
      ${scrubColumns(
        `${memoryColumnsSource} AND source_id=OLD.id`,
        (facts) => `${memorySource(facts)} AND ${sourceId(facts)}=OLD.id`
      )}
    END;
    ${scrubColumns(
      `${memoryColumnsSource} AND NOT ${memoryRetained('source_id', markedRevision)}`,
      (facts) =>
        `${memorySource(facts)} AND NOT ${memoryRetained(sourceId(facts), revision(facts))}`
    )}
  `
  }
];

const initialized = new WeakSet<Pick<SessionSqliteDatabase, 'query' | 'migrate'>>();

/** Both domains are optional. The second one to initialize installs the transactional projection. */
export async function enableMemoryHighlightRetention(
  db: Pick<SessionSqliteDatabase, 'query' | 'migrate'>
) {
  if (initialized.has(db)) return;
  const { rows } =
    await db.query(`SELECT 1 FROM keeco_schema_versions WHERE domain='highlights' AND version>=4
    AND EXISTS(SELECT 1 FROM keeco_schema_versions WHERE domain='core-memory-columns')`);
  if (!rows.length) return;
  await db.migrate('highlight-memory-retention', 1, memoryRetentionMigration);
  initialized.add(db);
}
