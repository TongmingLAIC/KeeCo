import type { EngineValue, StorageEngine } from '@keeco/storage';
export interface LoginEventFilter {
  method?: string;
  outcome?: string;
  surface?: string;
  user_id?: string;
  search?: string;
  from?: string;
  to?: string;
  sort: string;
  order: 'ASC' | 'DESC';
  page: number;
  pageSize: number;
}
export interface LoginEventReader {
  loginEvents(
    tenantId: string,
    filter: LoginEventFilter
  ): Promise<{ data: Record<string, unknown>[]; total: number }>;
}

const SORTS = ['created_at', 'email', 'method', 'outcome'];

/** Login history of every host; the host supplies the engine. */
export class SqlLoginEventReader implements LoginEventReader {
  constructor(private readonly engine: StorageEngine) {}
  async loginEvents(tenantId: string, filter: LoginEventFilter) {
    const params: EngineValue[] = [tenantId];
    const where = ['tenant_id=?'];
    for (const key of ['method', 'outcome', 'surface', 'user_id'] as const)
      if (filter[key] !== undefined) {
        params.push(filter[key]!);
        where.push(`${key}=?`);
      }
    if (filter.search !== undefined) {
      params.push(filter.search.replace(/[\\%_]/g, '\\$&'));
      where.push(`lower(email) LIKE '%' || lower(?) || '%' ESCAPE '\\'`);
    }
    if (filter.from) {
      params.push(filter.from);
      where.push('created_at>=?');
    }
    if (filter.to) {
      params.push(filter.to);
      where.push('created_at<=?');
    }
    const sort = SORTS.includes(filter.sort) ? filter.sort : 'created_at';
    const order = filter.order === 'ASC' ? 'ASC' : 'DESC';
    const [count, page] = await this.engine.transaction([
      { sql: `SELECT count(*) AS n FROM login_events WHERE ${where.join(' AND ')}`, params },
      {
        sql: `SELECT * FROM login_events WHERE ${where.join(' AND ')} ORDER BY ${sort} ${order},id ${order} LIMIT ? OFFSET ?`,
        params: [...params, filter.pageSize, (filter.page - 1) * filter.pageSize]
      }
    ]);
    return { data: page!.rows, total: Number(count!.rows[0]!['n']) };
  }
}
