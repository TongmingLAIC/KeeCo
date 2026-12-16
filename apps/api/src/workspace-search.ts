import {
  DocumentError,
  documentDigest,
  type DocumentContentReference,
  type DocumentContentStore
} from '@keeco/document';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import {
  personalWorkspaceSearchSources,
  workspaceSearchRoute,
  type SearchRow,
  type WorkspaceSearchInput,
  type WorkspaceSearchResult,
  type WorkspaceSearchSource
} from '@keeco/contracts/workspace-search';
export type {
  SearchRow,
  WorkspaceSearchInput,
  WorkspaceSearchCategory,
  WorkspaceSearchResult,
  WorkspaceSearchSource
} from '@keeco/contracts/workspace-search';
import { PluginUnavailableError } from './plugin-errors.js';
import { listedPublication } from './file-publications.js';
import { pgExecutor } from '@keeco/storage';
import { SqlSessionSearch, type SqlProjects } from '@keeco/session';
import type { webPluginPolicy } from './web-plugin-policy.js';

type Actor = { tenantId: string; userId: string };
type SearchSource = {
  category: Exclude<WorkspaceSearchResult['category'], 'sessions' | 'projects'>;
  sql: string;
  pluginCatalog?: boolean;
};

interface WebWorkspace {
  workspaceId: string;
  projects: SqlProjects;
  policy: Pick<ReturnType<typeof webPluginPolicy>, 'forSession' | 'withResourceAccess'>;
}

function webSessionSources(request: FastifyRequest, actor: Actor, workspace?: WebWorkspace) {
  const proof = request.sessionPrincipal?.accountAuthentication;
  const withProjects = async <T>(read: () => Promise<T>) => {
    if (!workspace) throw new PluginUnavailableError('项目');
    return workspace.policy.withResourceAccess(proof, actor, 'projects', ['projects.read'], read);
  };
  return personalWorkspaceSearchSources({
    projects: (query, take) => withProjects(() => workspace!.projects.search(actor, query, take)),
    async sessions(query, take) {
      if (!workspace) throw new PluginUnavailableError('会话');
      const permission = workspace.policy.forSession(proof);
      const read = (names: boolean) =>
        new SqlSessionSearch(workspace.projects, workspace.workspaceId, names).sessions(
          actor,
          query,
          take
        );
      const rows = await permission.withPermissions(actor, ['sessions.read'], async () => {
        let admitted = false;
        try {
          return await withProjects(() => {
            admitted = true;
            return read(true);
          });
        } catch (error) {
          // A project name can match on its own. Only fall back before a protected read has begun.
          if (admitted) throw error;
          return read(false);
        }
      });
      if (rows.length)
        await permission.withPermissions(actor, ['sessions.read'], async () => undefined);
      return rows;
    }
  });
}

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
    workspace?: WebWorkspace;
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
  app.post(workspaceSearchRoute.path, async (request, reply) => {
    const parsed = workspaceSearchRoute.body.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: 'search_invalid', message: '搜索条件无效' } });
    }
    const actor = options.resolveActor(request);
    if (!actor) {
      return reply
        .code(401)
        .send({ error: { code: 'authentication_required', message: '请先登录' } });
    }
    const respond = async (available: WorkspaceSearchSource[]) =>
      reply.send(
        await workspaceSearchRoute.handler(
          {
            sources: available,
            failed(category, err) {
              request.log.error({ err, category }, 'workspace search source failed');
            }
          },
          { body: parsed.data, params: {}, query: {} }
        )
      );
    if (options.sourcesForRequest)
      return respond(options.sourcesForRequest(request, actor, parsed.data));
    if (!options.pool) {
      return reply
        .code(503)
        .send({ error: { code: 'search_unavailable', message: '搜索服务暂不可用' } });
    }
    const pool = options.pool;
    const subjects = request.resourceActors ?? [actor];
    const available = sources.concat([{ category: 'capabilities', sql: '', pluginCatalog: true }]);
    return respond([
      ...subjects.flatMap((subject) => webSessionSources(request, subject, options.workspace)),
      ...available.map((source): WorkspaceSearchSource => ({
        category: source.category,
        async search(query, take) {
          if (source.pluginCatalog) {
            if (!options.searchPlugins) throw new Error('plugin_search_unavailable');
            return options.searchPlugins(actor, parsed.data.language, query, take);
          }
          let sql = source.sql;
          if (source.category === 'files') {
            const readiness = await pool.query<{ ready: boolean; trash_ready: boolean }>(
              "SELECT to_regclass('file_directories') IS NOT NULL AND to_regclass('file_placements') IS NOT NULL AS ready, to_regclass('file_catalog_trash') IS NOT NULL AS trash_ready"
            );
            if (!readiness.rows[0]?.ready) sql = filesWithoutDirectories;
            if (readiness.rows[0]?.trash_ready)
              sql = sql.replace(
                'SELECT * FROM entries ORDER BY',
                `SELECT * FROM entries e WHERE NOT EXISTS (
            SELECT 1 FROM file_catalog_trash t WHERE t.tenant_id=$1 AND t.owner_user_id=$2
              AND t.source_kind=e.kind AND t.source_id=e.id) ORDER BY`
              );
          }
          const pages = await Promise.all(
            subjects.map(async (subject) => {
              if (source.category === 'files')
                return searchFileObjects(pool, options.contentStore, sql, subject, query, take);
              const params = [subject.tenantId, subject.userId, query, take, 0];
              if (source.category === 'other') {
                if (options.withNotificationRead) {
                  try {
                    return await options.withNotificationRead(request, () =>
                      pgExecutor(pool).query<SearchRow>(sql, params)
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
              return pool.query<SearchRow>(sql, params);
            })
          );
          return pages.flatMap((page) => page.rows);
        }
      }))
    ]);
  });
}
