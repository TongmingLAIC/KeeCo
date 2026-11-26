import type { SqliteDriverPort } from '@keeco/storage/driver';
import { listedSessionSql } from '@keeco/session';
import type { SearchRow } from './workspace-search.js';

type Actor = { tenantId: string; userId: string };

/** Queries borrow the live host database; the composition root supplies the
 * existing application read intervals around each source. No second index. */
export class SqliteWorkspaceSearch {
  constructor(
    private readonly database: Pick<SqliteDriverPort, 'query'>,
    private readonly workspaceId: string
  ) {}

  async sessions(actor: Actor, query: string, take: number): Promise<SearchRow[]> {
    const result = await this.database.query(
      `
      WITH candidates AS (
        SELECT s.id, s.title, s.updated_at,
          COALESCE(p.name, '') AS location,
          CASE WHEN ?='' OR instr(lower(s.title),?)>0 OR instr(lower(COALESCE(p.name,'')),?)>0
            THEN 'title' ELSE 'content' END AS matched_field,
          (SELECT substr(json_extract(e.payload,'$.text'),
              max(1,instr(lower(json_extract(e.payload,'$.text')),?)-60),180)
            FROM session_items e WHERE e.session_id=s.id AND e.tenant_id=s.tenant_id AND ?<>''
              AND e.kind IN ('user_message','agent_message')
              AND instr(lower(json_extract(e.payload,'$.text')),?)>0
              AND (e.audience='members' OR (e.audience='editors' AND member.role IN ('owner','editor'))
                OR (e.audience='owner' AND member.role='owner'))
              AND (member.history_grant=1 OR COALESCE(member.history_from_input_seq,s.next_input_seq)<=0
                OR (json_type(e.payload, '$.sourceInputSeq') IN ('integer','real')
                  AND json_extract(e.payload,'$.sourceInputSeq')>=COALESCE(member.history_from_input_seq,s.next_input_seq))
                OR (json_extract(e.payload,'$.sourceInputSeq') IS NULL AND json_type(e.payload,'$.inputSeq') IN ('integer','real')
                  AND json_extract(e.payload,'$.inputSeq')>=COALESCE(member.history_from_input_seq,s.next_input_seq)))
            ORDER BY e.through_seq DESC LIMIT 1) AS excerpt
        FROM sessions s
        JOIN session_memberships member ON member.session_id=s.id AND member.tenant_id=s.tenant_id
          AND member.principal_type='human' AND member.principal_id=? AND member.status='active'
        LEFT JOIN project_sessions ps ON ps.session_id=s.id AND ps.tenant_id=s.tenant_id
        LEFT JOIN projects p ON p.id=ps.project_id AND p.tenant_id=s.tenant_id AND p.owner_user_id=?
          AND p.lifecycle<>'deleted'
        WHERE s.tenant_id=? AND s.workspace_id=? AND s.lifecycle<>'tombstoned' AND ${listedSessionSql}
          AND NOT EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=s.id AND i.tenant_id=s.tenant_id
            AND i.input_seq=1 AND json_extract(i.authority_ceiling,'$.executionBinding.agentDebug.agentId') IS NOT NULL)
      ) SELECT * FROM candidates WHERE matched_field='title' OR excerpt IS NOT NULL
      ORDER BY updated_at DESC,id LIMIT ?`,
      [
        query,
        query,
        query,
        query,
        query,
        query,
        actor.userId,
        actor.userId,
        actor.tenantId,
        this.workspaceId,
        take
      ]
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      kind: 'session',
      title: String(row.title),
      excerpt: String(row.excerpt ?? ''),
      location: String(row.location),
      updated_at: new Date(Number(row.updated_at)),
      matched_field: row.matched_field as 'title' | 'content'
    }));
  }
}
