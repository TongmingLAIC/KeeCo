import type { ProjectSessionPage } from '@keeco/contracts';

export const projectSessionPageSize = 50;
export interface ProjectSessionBatchRow {
  group_index: number | string;
  allowed: number | string | null;
  id: string | null;
  project_id: string | null;
  title: string | null;
  lifecycle: string | null;
  revision: number | string | null;
  updated_at: Date | number | string | null;
  cursor_at?: string | null;
}
/** Both storage adapters return the same bounded pages and opaque ownership denial. */
export function projectSessionPages(
  rows: readonly ProjectSessionBatchRow[],
  count: number
): ProjectSessionPage[] {
  return Array.from({ length: count }, (_, index) => {
    const selected = rows.filter((row) => Number(row.group_index) === index);
    if (!selected.length || selected[0]!.allowed === null)
      return { ok: false, error: { code: 'project_denied', message: '项目不存在或不可访问。' } };
    const sessions = selected.filter((row) => row.id !== null);
    const page = sessions.slice(0, projectSessionPageSize);
    const last = page.at(-1);
    return {
      ok: true,
      sessions: page.map((row) => ({
        id: row.id!,
        projectId: row.project_id!,
        title: row.title!,
        lifecycle: row.lifecycle!,
        revision: Number(row.revision),
        updatedAt: new Date(row.updated_at!).toISOString()
      })),
      ...(sessions.length > projectSessionPageSize && last
        ? {
            nextCursor: {
              id: last.id!,
              updatedAt: last.cursor_at ?? new Date(last.updated_at!).toISOString()
            }
          }
        : {})
    };
  });
}
