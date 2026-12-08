import type { Pool } from 'pg';
import type { SqliteDatabase } from '@keeco/storage';
type RetentionFact = { artifactId: string; digest: string | null };

/** Immutable revisions and resumable imports own their bytes, including disabled installations. */
export function sqlitePluginArtifactRetainer(db: SqliteDatabase) {
  return {
    retained: async (fact: RetentionFact) => {
      const tables = new Set(
        (
          await db.query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('plugin_standard_revisions','standard_plugin_state')"
          )
        ).rows.map((row) => row.name)
      );
      // Plugin state that has not been opened since it moved to rows still owns every artifact.
      if (tables.has('standard_plugin_state')) return true;
      if (!tables.has('plugin_standard_revisions')) return false;
      const found = await db.query(
        `SELECT 1 FROM (
      SELECT json_extract(a.value,'$.artifactId') AS id,json_extract(a.value,'$.digest') AS digest
      FROM plugin_standard_revisions r,json_each(r.record,'$.assets') a
      UNION ALL
      SELECT json_extract(a.value,'$.artifactId'),json_extract(a.value,'$.digest')
      FROM plugin_standard_imports r,json_each(r.record,'$.assets') a
    ) WHERE id=? OR (? IS NOT NULL AND digest=?) LIMIT 1`,
        [fact.artifactId, fact.digest, fact.digest]
      );
      return found.rows.length > 0;
    }
  };
}

export function pgPluginArtifactRetainer(pool: Pool) {
  return {
    retained: async (fact: RetentionFact) => {
      const found = await pool.query(
        `SELECT 1 FROM (
      SELECT a->>'artifactId' AS id,a->>'digest' AS digest FROM plugin_standard_revisions r,
        jsonb_array_elements(r.record->'assets') a
      UNION ALL
      SELECT a->>'artifactId',a->>'digest' FROM plugin_standard_imports r,
        jsonb_array_elements(r.record->'assets') a
    ) owned WHERE id=$1 OR ($2::text IS NOT NULL AND digest=$2) LIMIT 1`,
        [fact.artifactId, fact.digest]
      );
      return found.rows.length > 0;
    }
  };
}
