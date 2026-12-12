import type { TagUsageReader, TagUsageSnapshot, TagUsageSource } from './ports.js';

/** The part of a storage engine the reader uses; the host supplies the engine. */
export interface TagUsageDatabase {
  query(
    sql: string,
    params?: readonly (string | number | null)[]
  ): Promise<{ rows: readonly Record<string, unknown>[] }>;
  describe(table: string): Promise<readonly unknown[]>;
}

const CHUNK = 500;
const marks = (count: number) => Array.from({ length: count }, () => '?').join(',');

/**
 * Reference counts by exact tag ID: live models that carry the ID as a type
 * or feature or are linked to it, and linked agents where the agent catalog
 * and its links exist.
 */
export class SqlTagUsageReader implements TagUsageReader {
  constructor(private readonly db: TagUsageDatabase) {}

  async usageByIds(ids: readonly string[]): Promise<TagUsageSnapshot> {
    if (ids.length === 0) return { counts: new Map(), sources: [], unavailable: [] };
    const links = (await this.db.describe('asset_tag_links')).length > 0;
    const agents = links && (await this.db.describe('agent_catalog')).length > 0;
    const counts = new Map<string, number>();
    const add = (rows: readonly Record<string, unknown>[]) => {
      for (const row of rows) {
        const id = String(row['tag']);
        counts.set(id, (counts.get(id) ?? 0) + Number(row['n']));
      }
    };
    const unique = [...new Set(ids)];
    for (let start = 0; start < unique.length; start += CHUNK) {
      const part = unique.slice(start, start + CHUNK);
      const linked = links
        ? ` UNION ALL SELECT l.tag_id AS tag, l.asset_id AS model FROM asset_tag_links l
              JOIN models m ON m.id=l.asset_id AND NOT m.deleted
             WHERE l.asset_kind='model' AND l.tag_id IN (${marks(part.length)})`
        : '';
      add(
        (
          await this.db.query(
            `SELECT tag, count(DISTINCT model) AS n FROM (
               SELECT v.value AS tag, v.model_id AS model FROM model_list_values v
                 JOIN models m ON m.id=v.model_id AND NOT m.deleted
                WHERE v.field IN ('model_type','model_feature') AND v.value IN (${marks(part.length)})${linked}
             ) used GROUP BY tag`,
            links ? [...part, ...part] : part
          )
        ).rows
      );
      if (agents)
        add(
          (
            await this.db.query(
              `SELECT l.tag_id AS tag, count(DISTINCT l.asset_id) AS n FROM asset_tag_links l
                 JOIN agent_catalog a ON a.id=l.asset_id
                WHERE l.asset_kind='agent' AND l.tag_id IN (${marks(part.length)}) GROUP BY l.tag_id`,
              part
            )
          ).rows
        );
    }
    const sources: TagUsageSource[] = agents ? ['models', 'agents'] : ['models'];
    return { counts, sources, unavailable: agents ? [] : ['agents'] };
  }
}
