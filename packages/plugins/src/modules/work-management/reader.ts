import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import type { ProjectActor } from '@keeco/session';
import type { WorkManagementReader } from './service.js';

const RUN_PAGE = 50;

/** `lower(column)` contains `lower(query)`, with the query's LIKE wildcards taken literally. */
const contains = (column: string) => `lower(${column}) LIKE '%' || lower(?) || '%' ESCAPE '!'`;
const literal = (query: string) => query.replace(/[!%_]/g, (char) => `!${char}`);

function actorsMatch(
  tenant: string,
  user: string,
  actors: readonly ProjectActor[]
): { sql: string; params: string[] } {
  return {
    sql: `(${actors.map(() => `(${tenant} = ? AND ${user} = ?)`).join(' OR ')})`,
    params: actors.flatMap((actor) => [actor.tenantId, actor.userId])
  };
}

function sourceInputSeq(input: EngineValue | undefined): number | null {
  if (typeof input !== 'string') return null;
  const value = (JSON.parse(input) as { sessionContext?: { sourceInputSeq?: unknown } } | null)
    ?.sessionContext?.sourceInputSeq;
  const seq = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(seq) ? seq : null;
}

/** Read projections over the session, project and run tables of the host; never a second store. */
export class SqlWorkManagementReader implements WorkManagementReader {
  constructor(private readonly engine: StorageEngine) {}

  async projectOwner(id: string) {
    const row = (
      await this.engine.query('SELECT tenant_id, owner_user_id FROM projects WHERE id = ?', [id])
    ).rows[0];
    return row
      ? { tenant_id: String(row['tenant_id']), owner_user_id: String(row['owner_user_id']) }
      : undefined;
  }

  async sessionScope(id: string) {
    const row = (await this.engine.query('SELECT tenant_id FROM sessions WHERE id = ?', [id]))
      .rows[0];
    return row ? { tenant_id: String(row['tenant_id']) } : undefined;
  }

  async searchProjects(
    actors: ProjectActor[],
    lifecycle: string,
    query: string,
    limit: number,
    offset: number
  ) {
    if (actors.length === 0) return [];
    const owned = actorsMatch('p.tenant_id', 'p.owner_user_id', actors);
    const conditions = [owned.sql];
    const params: EngineValue[] = [...owned.params];
    if (lifecycle !== 'all') {
      conditions.push('p.lifecycle = ?');
      params.push(lifecycle);
    }
    if (query !== '') {
      conditions.push(contains(`p.name || ' ' || p.description`));
      params.push(literal(query));
    }
    const { rows } = await this.engine.query(
      `SELECT p.id FROM projects p WHERE ${conditions.join(' AND ')}
       ORDER BY p.updated_at DESC, p.id LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return rows.map((row) => ({ id: String(row['id']) }));
  }

  async searchSessions(
    actors: ProjectActor[],
    lifecycle: string,
    query: string,
    projectId: string | null,
    limit: number,
    offset: number
  ) {
    if (actors.length === 0) return [];
    const member = actorsMatch('m.tenant_id', 'm.principal_id', actors);
    const conditions = [
      member.sql,
      "m.principal_type = 'human'",
      "m.status = 'active'",
      "s.lifecycle <> 'tombstoned'"
    ];
    const params: EngineValue[] = [...member.params];
    if (lifecycle !== 'all') {
      conditions.push('s.lifecycle = ?');
      params.push(lifecycle);
    }
    if (query !== '') {
      conditions.push(contains('s.title'));
      params.push(literal(query));
    }
    if (projectId !== null) {
      conditions.push(
        'EXISTS (SELECT 1 FROM project_sessions ps WHERE ps.session_id = s.id AND ps.tenant_id = s.tenant_id AND ps.project_id = ?)'
      );
      params.push(projectId);
    }
    const { rows } = await this.engine.query(
      `SELECT DISTINCT s.id, s.updated_at FROM sessions s
       JOIN session_memberships m ON m.session_id = s.id AND m.tenant_id = s.tenant_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY s.updated_at DESC, s.id LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return rows.map((row) => ({ id: String(row['id']) }));
  }

  /** The latest root run, or the latest one that a reading position at `fromSeq` still covers. */
  async latestRun(tenantId: string, sessionId: string, fromSeq: number) {
    for (let offset = 0; ; offset += RUN_PAGE) {
      const { rows } = await this.engine.query(
        `SELECT id, status, updated_at, input FROM agent_runs
         WHERE tenant_id = ? AND session_id = ? AND run_role <> 'child'
         ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [tenantId, sessionId, fromSeq === 0 ? 1 : RUN_PAGE, offset]
      );
      const run = rows.find(
        (row) => fromSeq === 0 || (sourceInputSeq(row['input']) ?? -Infinity) >= fromSeq
      );
      if (run)
        return {
          id: String(run['id']),
          status: String(run['status']),
          updated_at: new Date(String(run['updated_at']))
        };
      if (fromSeq === 0 || rows.length < RUN_PAGE) return undefined;
    }
  }
}
