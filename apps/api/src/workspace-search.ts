import {
  DocumentError,
  documentDigest,
  type DocumentContentReference,
  type DocumentContentStore
} from '@keeco/document';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, QueryResultRow } from 'pg';
import { z } from 'zod';
import { PluginUnavailableError } from './plugin-errors.js';
import { listedPublication } from './file-publications.js';
import { pgExecutor } from '@keeco/storage';

const requestSchema = z.object({
  language: z.enum(['zh', 'en']).default('zh'),
  query: z.string().trim().max(120).default(''),
  category: z
    .enum([
      'all',
      'files',
      'projects',
      'knowledge',
      'sessions',
      'matters',
      'memory',
      'capabilities',
      'other'
    ])
    .default('all'),
  offset: z.number().int().min(0).max(2000).default(0)
});

export type WorkspaceSearchInput = z.infer<typeof requestSchema>;
export interface WorkspaceSearchSource {
  category: Exclude<WorkspaceSearchCategory, 'all'>;
  search(query: string, take: number): Promise<SearchRow[]>;
}

export type WorkspaceSearchCategory = z.infer<typeof requestSchema>['category'];
export interface WorkspaceSearchResult {
  id: string;
  kind: string;
  category: Exclude<WorkspaceSearchCategory, 'all'>;
  title: string;
  excerpt: string;
  location: string;
  href: string;
  updatedAt: string;
  matchedField: 'title' | 'content';
}

type Actor = { tenantId: string; userId: string };
export type SearchRow = QueryResultRow & {
  id: string;
  kind: string;
  title: string;
  excerpt: string;
  location: string;
  updated_at: Date;
  matched_field: 'title' | 'content';
  parent_id?: string;
  scope?: string;
};
type SearchSource = {
  category: WorkspaceSearchResult['category'];
  sql: string;
  pluginCatalog?: boolean;
};

// Each source applies the same actor restriction as its owning product surface.
// These bounded live queries avoid a stale search index exposing removed content.
// Standard catalog fields are scalar JSON strings; translations are stored separately.
const localized = (field: 'name' | 'description') =>
  `COALESCE(NULLIF(i18n->'translations'->(CASE WHEN $6::text='zh' THEN 'zh-CN' ELSE $6 END)->>'${field}',''), ${field} #>> '{}', '')`;
const capabilityName = localized('name');
const capabilityDescription = localized('description');
const automationSearch = `SELECT id, 'automation'::text AS kind, definition->>'name' AS title,
          left(COALESCE(definition->>'prompt', ''), 180) AS excerpt,
          '自动任务'::text AS location, updated_at,
          CASE WHEN strpos(lower(COALESCE(definition->>'name','')), $3)>0
            THEN 'title' ELSE 'content' END AS matched_field
        FROM automation_tasks WHERE tenant_id=$1 AND owner_user_id=$2 AND deleted_at IS NULL
          AND ($3='' OR strpos(lower(COALESCE(definition->>'name','') || ' ' ||
            COALESCE(definition->>'prompt','')), $3)>0)`;
const sources: SearchSource[] = [
  {
    category: 'projects',
    sql: `SELECT id, 'project'::text AS kind, name AS title, left(description,180) AS excerpt,
      '项目'::text AS location, updated_at,
      CASE WHEN strpos(lower(name),$3)>0 THEN 'title' ELSE 'content' END AS matched_field
      FROM projects WHERE tenant_id=$1 AND owner_user_id=$2 AND lifecycle<>'deleted'
        AND ($3='' OR strpos(lower(name || ' ' || description),$3)>0)
      ORDER BY updated_at DESC,id LIMIT $4 OFFSET $5`
  },
  {
    category: 'files',
    sql: `
      WITH latest_documents AS (
        SELECT DISTINCT ON (document_id) document_id AS id,
          COALESCE(NULLIF(source_name, ''), document_id || '.' || format) AS title,
          format, content, created_at
        FROM document_revisions
        WHERE tenant_id=$1 AND owner_user_id=$2
        ORDER BY document_id, version DESC
      ), entries AS (
        SELECT id, 'folder'::text AS kind, name AS title, ''::text AS excerpt,
          '会话产物'::text AS location, created_at AS updated_at,
          'title'::text AS matched_field, parent_id,
          NULL::text AS scope
        FROM file_directories WHERE tenant_id=$1 AND owner_user_id=$2
          AND ($3='' OR strpos(lower(name), $3)>0)
        UNION ALL
        SELECT d.id, 'document', COALESCE(p.name, d.title),
          CASE WHEN d.format IN ('md','txt') AND octet_length(d.content)<1048576
            THEN left(convert_from(d.content, 'UTF8'), 180) ELSE '' END,
          '会话产物', d.created_at,
          CASE WHEN strpos(lower(COALESCE(p.name, d.title)), $3)>0 THEN 'title' ELSE 'content' END,
          p.parent_id, NULL
        FROM latest_documents d
        LEFT JOIN file_placements p ON p.tenant_id=$1 AND p.owner_user_id=$2
          AND p.source_kind='document' AND p.source_id=d.id
        WHERE $3='' OR strpos(lower(COALESCE(p.name, d.title)), $3)>0
          OR (d.format IN ('md','txt') AND octet_length(d.content)<1048576
            AND strpos(lower(convert_from(d.content, 'UTF8')), $3)>0)
        UNION ALL
        SELECT substring(a.idempotency_key from length('document-host:' || $2 || ':') + 1),
          'attachment', COALESCE(p.name, a.name), '', '会话产物', a.updated_at,
          'title', p.parent_id, NULL
        FROM artifacts a
        LEFT JOIN file_placements p ON p.tenant_id=$1 AND p.owner_user_id=$2
          AND p.source_kind='attachment'
          AND p.source_id=substring(a.idempotency_key from length('document-host:' || $2 || ':') + 1)
        WHERE a.tenant_id=$1 AND a.created_by=$2 AND a.status='available'
          AND starts_with(a.idempotency_key, 'document-host:' || $2 || ':')
          AND ${listedPublication("substring(a.idempotency_key from length('document-host:' || $2 || ':') + 1)")}
          AND ($3='' OR strpos(lower(COALESCE(p.name, a.name)), $3)>0)
      )
      SELECT * FROM entries ORDER BY updated_at DESC LIMIT $4 OFFSET $5`
  },
  {
    category: 'knowledge',
    sql: `
      WITH entries AS (
        SELECT b.id, 'knowledge-base'::text AS kind, b.name AS title,
          b.description AS excerpt,
          CASE WHEN b.owner_user_id IS NULL THEN '团队知识' ELSE '个人知识' END AS location,
          b.updated_at, 'title'::text AS matched_field, NULL::text AS parent_id,
          CASE WHEN b.owner_user_id IS NULL THEN 'tenant' ELSE 'self' END AS scope
        FROM knowledge_bases b
        WHERE b.tenant_id=$1 AND (b.owner_user_id IS NULL OR b.owner_user_id=$2)
          AND b.enabled AND ($3='' OR strpos(lower(b.name || ' ' || b.description), $3)>0)
        UNION ALL
        SELECT d.id, 'knowledge-document', d.name, COALESCE(ch.content, ''),
          CASE WHEN b.owner_user_id IS NULL THEN '团队知识 · ' ELSE '个人知识 · ' END || b.name,
          d.updated_at,
          CASE WHEN strpos(lower(d.name), $3)>0 THEN 'title' ELSE 'content' END,
          b.id,
          CASE WHEN b.owner_user_id IS NULL THEN 'tenant' ELSE 'self' END
        FROM knowledge_documents d
        JOIN knowledge_bases b ON b.id=d.knowledge_base_id AND b.tenant_id=d.tenant_id
        LEFT JOIN LATERAL (
          SELECT left(c.content, 180) AS content
          FROM embedded_knowledge_chunks c
          WHERE b.engine_type='embedded' AND c.dataset_id=b.engine_dataset_id
            AND c.document_id=d.engine_document_id AND $3<>''
            AND strpos(lower(c.content), $3)>0
          ORDER BY c.ordinal LIMIT 1
        ) ch ON true
        WHERE d.tenant_id=$1 AND d.status<>'deleted' AND b.enabled
          AND (b.owner_user_id IS NULL OR b.owner_user_id=$2)
          AND ($3='' OR strpos(lower(d.name), $3)>0 OR ch.content IS NOT NULL)
      )
      SELECT * FROM entries ORDER BY updated_at DESC LIMIT $4 OFFSET $5`
  },
  {
    category: 'sessions',
    sql: `
      SELECT s.id, 'session'::text AS kind, s.title,
        COALESCE(m.content, '') AS excerpt,
        COALESCE(p.name, CASE WHEN ps.project_id IS NULL THEN '未归入项目' ELSE '会话' END) AS location,
        s.updated_at,
        CASE WHEN strpos(lower(s.title), $3)>0 OR strpos(lower(COALESCE(p.name,'')), $3)>0
          THEN 'title' ELSE 'content' END AS matched_field
      FROM sessions s
      JOIN session_memberships member ON member.session_id=s.id AND member.tenant_id=s.tenant_id
        AND member.principal_type='human' AND member.principal_id=$2 AND member.status='active'
      LEFT JOIN project_sessions ps ON ps.session_id=s.id AND ps.tenant_id=s.tenant_id
      LEFT JOIN projects p ON p.id=ps.project_id AND p.tenant_id=s.tenant_id AND p.owner_user_id=$2
      LEFT JOIN LATERAL (
        SELECT left(e.payload->>'text', 180) AS content FROM session_events e
        WHERE e.session_id=s.id AND $3<>'' AND strpos(lower(e.payload->>'text'), $3)>0
          AND (e.audience='members' OR (e.audience='editors' AND member.role IN ('owner','editor'))
            OR (e.audience='owner' AND member.role='owner'))
          AND (member.history_grant OR COALESCE(member.history_from_input_seq,s.next_input_seq)<=0 OR (
            CASE WHEN jsonb_typeof(COALESCE(NULLIF(e.payload->'sourceInputSeq','null'::jsonb),e.payload->'inputSeq'))='number'
              THEN (COALESCE(e.payload->>'sourceInputSeq',e.payload->>'inputSeq'))::numeric
              ELSE NULL END >= COALESCE(member.history_from_input_seq,s.next_input_seq)))
        ORDER BY e.seq DESC LIMIT 1
      ) m ON true
      WHERE s.tenant_id=$1 AND s.lifecycle<>'tombstoned'
        AND ($3='' OR strpos(lower(s.title), $3)>0 OR strpos(lower(COALESCE(p.name,'')), $3)>0 OR m.content IS NOT NULL)
      ORDER BY s.updated_at DESC, s.id LIMIT $4 OFFSET $5`
  },
  {
    category: 'matters',
    sql: `
      SELECT m.id, 'matter'::text AS kind, m.title,
        left(m.description, 180) AS excerpt, '事项与任务'::text AS location,
        m.updated_at,
        CASE WHEN strpos(lower(m.title), $3)>0 THEN 'title' ELSE 'content' END AS matched_field
      FROM matters m
      WHERE m.tenant_id=$1
        AND EXISTS (SELECT 1 FROM matter_members mm
          WHERE mm.tenant_id=m.tenant_id AND mm.matter_id=m.id
            AND mm.principal_type='human' AND mm.principal_id=$2 AND mm.status='active')
        AND ($3='' OR strpos(lower(m.title || ' ' || m.description), $3)>0)
      ORDER BY m.updated_at DESC LIMIT $4 OFFSET $5`
  },
  {
    category: 'memory',
    sql: `
      WITH entries AS (
        SELECT DISTINCT ON (r.scope_id) r.id, 'memory'::text AS kind, '个人记忆'::text AS title, left(coalesce(r.body,''),180) AS excerpt, '个人记忆'::text AS location, r.updated_at,
          CASE WHEN strpos('个人记忆',$3)>0 THEN 'title' ELSE 'content' END AS matched_field
        FROM memory_records r JOIN identity_account_memberships m ON m.account_id=r.owner_account_id AND m.status='linked'
        JOIN identity_accounts a ON a.id=m.account_id AND a.owner_user_id=m.user_id AND a.status='active'
        JOIN identity_tenants t ON t.id=m.tenant_id AND t.status='active' AND NOT t.sso_required
        WHERE m.tenant_id=$1 AND m.user_id=$2 AND r.scope_kind='personal' AND NOT r.deleted
          AND ($3='' OR strpos(lower('个人记忆 '||coalesce(r.body,'')),$3)>0)
        ORDER BY r.scope_id,r.created_at,r.id
      ) SELECT * FROM entries ORDER BY updated_at DESC LIMIT $4 OFFSET $5`
  },
  {
    category: 'capabilities',
    sql: `
      WITH entries AS (
        SELECT id, 'agent'::text AS kind, ${capabilityName} AS title, ''::text AS excerpt,
          '智能体中心'::text AS location, updated_at,
          'title'::text AS matched_field, NULL::text AS scope
        FROM agents a WHERE tenant_id=$1
          AND (created_by=$2 OR EXISTS (SELECT 1 FROM agent_installations ai
            WHERE ai.tenant_id=a.tenant_id AND ai.agent_id=a.id AND ai.status='installed'))
          AND ($3='' OR strpos(lower(${capabilityName}), $3)>0)
        UNION ALL
        SELECT id, 'skill', ${capabilityName}, ${capabilityDescription}, '技能', updated_at,
          CASE WHEN strpos(lower(${capabilityName}), $3)>0 THEN 'title' ELSE 'content' END, NULL
        FROM skills WHERE tenant_id=$1 AND status='active'
          AND ($3='' OR strpos(lower(${capabilityName} || ' ' || ${capabilityDescription}), $3)>0)
        UNION ALL
        SELECT id, 'workflow', ${capabilityName}, ${capabilityDescription}, '工作流', updated_at,
          CASE WHEN strpos(lower(${capabilityName}), $3)>0 THEN 'title' ELSE 'content' END, NULL
        FROM workflows WHERE tenant_id=$1 AND created_by=$2
          AND ($3='' OR strpos(lower(${capabilityName} || ' ' || ${capabilityDescription}), $3)>0)
        UNION ALL
        SELECT id, 'model', ${capabilityName}, COALESCE(upstream_model_name, ''),
          '模型', updated_at,
          CASE WHEN strpos(lower(${capabilityName}), $3)>0 THEN 'title' ELSE 'content' END, NULL
        FROM models m WHERE tenant_id=$1 AND NOT deleted AND status='enabled'
          AND (owner_user_id=$2 OR EXISTS (SELECT 1 FROM model_grants g
            WHERE g.tenant_id=m.tenant_id AND g.model_catalog_id=m.id
              AND g.status='active' AND NOT g.deleted
              AND ((g.scope='tenant' AND g.subject_id=$1)
                OR (g.scope='user' AND g.subject_id=$2))))
          AND ($3='' OR strpos(lower(${capabilityName} || ' ' ||
            COALESCE(upstream_model_name,'')), $3)>0)
      )
      SELECT * FROM entries ORDER BY updated_at DESC LIMIT $4 OFFSET $5`
  },
  {
    category: 'other',
    sql: `
      WITH entries AS (
        ${automationSearch}
        UNION ALL
        SELECT id, 'notification', title, left(body, 180), '通知中心', updated_at,
          CASE WHEN strpos(lower(title), $3)>0 THEN 'title' ELSE 'content' END
        FROM app_notifications WHERE tenant_id=$1 AND user_id=$2
          AND ($3='' OR strpos(lower(title || ' ' || body), $3)>0)
      )
      SELECT * FROM entries ORDER BY updated_at DESC LIMIT $4 OFFSET $5`
  }
];

// Document authority predates the optional file directory migration. Keep
// those owned documents searchable while a node is waiting for that migration.
const filesWithoutDirectories = `
  WITH latest_documents AS (
    SELECT DISTINCT ON (document_id) document_id AS id,
      COALESCE(NULLIF(source_name, ''), document_id || '.' || format) AS title,
      format, content, created_at
    FROM document_revisions
    WHERE tenant_id=$1 AND owner_user_id=$2
    ORDER BY document_id, version DESC
  ), entries AS (
    SELECT id, 'document'::text AS kind, title,
      CASE WHEN format IN ('md','txt') AND octet_length(content)<1048576
        THEN left(convert_from(content, 'UTF8'), 180) ELSE '' END AS excerpt,
      '会话产物'::text AS location, created_at AS updated_at,
      CASE WHEN strpos(lower(title), $3)>0 THEN 'title' ELSE 'content' END AS matched_field,
      NULL::text AS parent_id, NULL::text AS scope
    FROM latest_documents
    WHERE $3='' OR strpos(lower(title), $3)>0
      OR (format IN ('md','txt') AND octet_length(content)<1048576
        AND strpos(lower(convert_from(content, 'UTF8')), $3)>0)
    UNION ALL
    SELECT substring(idempotency_key from length('document-host:' || $2 || ':') + 1),
      'attachment', name, '', '会话产物', updated_at, 'title', NULL, NULL
    FROM artifacts
    WHERE tenant_id=$1 AND created_by=$2 AND status='available'
      AND starts_with(idempotency_key, 'document-host:' || $2 || ':')
      AND ${listedPublication("substring(idempotency_key from length('document-host:' || $2 || ':') + 1)")}
      AND ($3='' OR strpos(lower(name), $3)>0)
  )
  SELECT * FROM entries ORDER BY updated_at DESC LIMIT $4 OFFSET $5`;

function href(row: SearchRow): string {
  const id = encodeURIComponent(row.id);
  switch (row.kind) {
    case 'project':
      return `/projects?project=${id}`;
    case 'folder':
      return `/files?folderId=${id}`;
    case 'document':
    case 'attachment':
      return `/files?${row.parent_id ? `folderId=${encodeURIComponent(row.parent_id)}&` : ''}fileKind=${row.kind}&fileId=${id}`;
    case 'knowledge-base':
      return `/knowledge?scope=${row.scope}&id=${id}`;
    case 'knowledge-document':
      return `/knowledge?scope=${row.scope}&id=${encodeURIComponent(row.parent_id ?? '')}&documentId=${id}`;
    case 'session':
      return `/session/${id}`;
    case 'matter':
      return `/matter?matterId=${id}`;
    case 'todo':
      return `/?homeView=todos&todoId=${id}`;
    case 'memory':
      return '/memory/personal';
    case 'agent':
      return `/market/agent?id=${id}`;
    case 'skill':
      return `/market/skill?id=${id}`;
    case 'workflow':
      return `/market/workflow?id=${id}`;
    case 'plugin':
      return `/market/plugin?id=${id}&sourceId=${encodeURIComponent(row.scope ?? '')}`;
    case 'standard-plugin':
      return `/market/plugins?plugin=${encodeURIComponent(row.scope!)}`;
    case 'model':
      return '/market/models';
    case 'automation':
      return `/automations?id=${id}`;
    default:
      return '/notifications';
  }
}

/** Scan bounded windows in result order. File bytes stay in their owner store;
 * each small text document is read at its selected revision, never all at once. */
async function searchFileObjects(
  pool: Pool,
  contentStore: DocumentContentStore | undefined,
  sql: string,
  actor: Actor,
  query: string,
  needed: number
): Promise<{ rows: SearchRow[] }> {
  const matches: SearchRow[] = [];
  for (let offset = 0; matches.length < needed; offset += 100) {
    const page = await pool.query<SearchRow>(sql, [actor.tenantId, actor.userId, '', 100, offset]);
    for (const row of page.rows) {
      const titleMatch = !query || row.title.toLocaleLowerCase().includes(query);
      let text = '';
      if (row.kind === 'document') {
        const rowFile = (
          await pool.query<{
            content: Buffer | null;
            content_ref: DocumentContentReference | null;
            content_digest: string;
          }>(
            `SELECT content,content_ref,content_digest FROM (
             SELECT content,content_ref,content_digest,format FROM document_revisions
             WHERE tenant_id=$1 AND owner_user_id=$2 AND document_id=$3 ORDER BY version DESC LIMIT 1
           ) latest WHERE format IN ('md','txt','markdown','text','code')
             AND coalesce((content_ref->>'bytes')::bigint,octet_length(content)) <= 1048576`,
            [actor.tenantId, actor.userId, row.id]
          )
        ).rows[0];
        if (rowFile) {
          if (rowFile.content_ref && !contentStore)
            throw new DocumentError('document_invalid', 'document: file storage is not configured');
          const bytes = rowFile.content_ref
            ? await contentStore!.get(actor, row.id, rowFile.content_ref)
            : rowFile.content;
          if (!bytes || documentDigest(bytes) !== rowFile.content_digest)
            throw new DocumentError('document_invalid', 'document: file integrity check failed');
          text = bytes.toString('utf8');
        }
      }
      if (titleMatch || text.toLocaleLowerCase().includes(query)) {
        matches.push({
          ...row,
          excerpt: text.slice(0, 180),
          matched_field: titleMatch ? 'title' : 'content'
        });
        if (matches.length >= needed) break;
      }
    }
    if (page.rows.length < 100) break;
  }
  return { rows: matches };
}

export function registerWorkspaceSearchRoutes(
  app: FastifyInstance,
  options: {
    pool?: Pool | null;
    sourcesForRequest?: (
      request: FastifyRequest,
      actor: Actor,
      input: WorkspaceSearchInput
    ) => WorkspaceSearchSource[];
    contentStore?: DocumentContentStore | undefined;
    resolveActor: (request: FastifyRequest) => Actor | null;
    searchPlugins?: (
      actor: Actor,
      language: 'zh' | 'en',
      query: string,
      take: number
    ) => Promise<SearchRow[]>;
    withNotificationRead?<T>(request: FastifyRequest, action: () => Promise<T>): Promise<T>;
  }
): void {
  app.post('/api/v1/search/query', async (request, reply) => {
    const parsed = requestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: 'search_invalid', message: '搜索条件无效' } });
    }
    const actor = options.resolveActor(request);
    if (!actor) {
      return reply
        .code(401)
        .send({ error: { code: 'authentication_required', message: '请先登录' } });
    }
    if (options.sourcesForRequest) {
      const available = options.sourcesForRequest(request, actor, parsed.data);
      const selected = available.filter(
        (source) => parsed.data.category === 'all' || source.category === parsed.data.category
      );
      const limit = parsed.data.category === 'all' ? 5 : 20;
      const offset = parsed.data.category === 'all' ? 0 : parsed.data.offset;
      const settled = await Promise.allSettled(
        selected.map(async (source) => ({
          rows: await source.search(parsed.data.query.toLocaleLowerCase(), limit + offset + 1)
        }))
      );
      const result = workspaceSearchResponse(selected, settled, offset, limit, request);
      if (!selected.length && parsed.data.category !== 'all')
        result.unavailable.push(parsed.data.category);
      return reply.send({
        ...result,
        categories: [...new Set(available.map((source) => source.category))]
      });
    }
    if (!options.pool) {
      return reply
        .code(503)
        .send({ error: { code: 'search_unavailable', message: '搜索服务暂不可用' } });
    }
    const query = parsed.data.query.toLocaleLowerCase();
    let selected: SearchSource[] = sources
      .concat([{ category: 'capabilities', sql: '', pluginCatalog: true }])
      .filter(
        (source) => parsed.data.category === 'all' || source.category === parsed.data.category
      );
    if (selected.some((source) => source.category === 'files')) {
      const readiness = await options.pool.query<{ ready: boolean; trash_ready: boolean }>(
        "SELECT to_regclass('file_directories') IS NOT NULL AND to_regclass('file_placements') IS NOT NULL AS ready, to_regclass('file_catalog_trash') IS NOT NULL AS trash_ready"
      );
      if (readiness.rows[0]?.trash_ready) {
        selected = selected.map((source) =>
          source.category === 'files'
            ? {
                ...source,
                sql: source.sql.replace(
                  'SELECT * FROM entries ORDER BY',
                  `SELECT * FROM entries e WHERE NOT EXISTS (
            SELECT 1 FROM file_catalog_trash t WHERE t.tenant_id=$1 AND t.owner_user_id=$2
              AND t.source_kind=e.kind AND t.source_id=e.id) ORDER BY`
                )
              }
            : source
        );
      }
      if (!readiness.rows[0]?.ready) {
        selected = selected.map((source) =>
          source.category === 'files' ? { ...source, sql: filesWithoutDirectories } : source
        );
      }
    }
    const limit = parsed.data.category === 'all' ? 5 : 20;
    const offset = parsed.data.category === 'all' ? 0 : parsed.data.offset;
    const subjects = request.resourceActors ?? [actor];
    const settled = await Promise.allSettled(
      selected.map(async (source) => {
        if (source.pluginCatalog) {
          if (!options.searchPlugins) throw new Error('plugin_search_unavailable');
          const rows = await options.searchPlugins(
            actor,
            parsed.data.language,
            query,
            limit + offset + 1
          );
          return { rows };
        }
        const pages = await Promise.all(
          subjects.map(async (subject) => {
            const pool = options.pool!;
            const take = limit + offset + 1;
            if (source.category === 'files')
              return searchFileObjects(
                pool,
                options.contentStore,
                source.sql,
                subject,
                query,
                take
              );
            const params = [subject.tenantId, subject.userId, query, take, 0];
            if (source.category === 'other') {
              if (options.withNotificationRead) {
                try {
                  return await options.withNotificationRead(request, () =>
                    pgExecutor(pool).query<SearchRow>(source.sql, params)
                  );
                } catch (error) {
                  if (
                    !(error instanceof PluginUnavailableError) &&
                    !(error instanceof Error && 'statusCode' in error && error.statusCode === 403)
                  )
                    throw error;
                }
              }
              return pool.query<SearchRow>(
                automationSearch + ' ORDER BY updated_at DESC LIMIT $4 OFFSET $5',
                params
              );
            }
            if (source.category === 'capabilities') params.push(parsed.data.language);
            return pool.query<SearchRow>(source.sql, params);
          })
        );
        const unique = new Map(
          pages.flatMap((page) => page.rows).map((row) => [`${row.kind}:${row.id}`, row])
        );
        const rows = [...unique.values()].sort(
          (a, b) => b.updated_at.getTime() - a.updated_at.getTime() || a.id.localeCompare(b.id)
        );
        return { rows };
      })
    );
    return reply.send(workspaceSearchResponse(selected, settled, offset, limit, request));
  });
}

function workspaceSearchResponse(
  selected: readonly { category: WorkspaceSearchResult['category'] }[],
  settled: PromiseSettledResult<{ rows: SearchRow[] }>[],
  offset: number,
  limit: number,
  request: FastifyRequest
) {
  const results: WorkspaceSearchResult[] = [];
  const unavailable: WorkspaceSearchResult['category'][] = [];
  let hasMore = false;
  const grouped = new Map<WorkspaceSearchResult['category'], SearchRow[]>();
  settled.forEach((outcome, index) => {
    const category = selected[index]!.category;
    if (outcome.status === 'rejected') {
      request.log.error({ err: outcome.reason, category }, 'workspace search source failed');
      unavailable.push(category);
      return;
    }
    grouped.set(category, [...(grouped.get(category) ?? []), ...outcome.value.rows]);
  });
  for (const [category, candidates] of grouped) {
    const unique = new Map(candidates.map((row) => [`${row.kind}:${row.id}`, row]));
    const rows = [...unique.values()].sort(
      (a, b) => b.updated_at.getTime() - a.updated_at.getTime() || a.id.localeCompare(b.id)
    );
    if (rows.length > offset + limit) hasMore = true;
    for (const row of rows.slice(offset, offset + limit)) {
      results.push({
        id: row.id,
        kind: row.kind,
        category,
        title: row.title,
        excerpt: row.excerpt ?? '',
        location: row.location,
        href: href(row),
        updatedAt: row.updated_at.toISOString(),
        matchedField: row.matched_field
      });
    }
  }
  results.sort((a, b) => {
    if (a.matchedField !== b.matchedField) return a.matchedField === 'title' ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  return { items: results, unavailable: [...new Set(unavailable)], hasMore };
}
