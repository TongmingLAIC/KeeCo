import type { Pool } from 'pg';
import type { KnowledgeActor, KnowledgeBase, KnowledgeService } from '@keeco/knowledge';
import { authorizeContexts } from '@keeco/plugin-permissions/context';
import type { CapabilityPermissionPort } from '@keeco/plugin-permissions';
import type { BuiltinToolContribution } from '../types.js';
import {
  knowledgeBaseSearchSchema,
  knowledgeCapabilityDefinitions,
  knowledgeSourceSchema,
  knowledgeToolSchema
} from './capabilities.js';

export interface KnowledgeToolsOptions {
  readonly pool: Pool;
  /** The host authorization entry; the module never constructs its own. */
  readonly permissions: CapabilityPermissionPort;
  readonly knowledge: KnowledgeService;
}

/**
 * The three delegated knowledge tools. Every call resolves its authorized
 * resource contexts through the host permission port first, then applies the
 * live ACLs of each knowledge base before returning anything.
 */
export function knowledgeTools(options: KnowledgeToolsOptions): BuiltinToolContribution[] {
  const { pool, permissions, knowledge } = options;
  return knowledgeCapabilityDefinitions.map((definition) => ({
    id: definition.id,
    display: { provider: definition.domain, operation: definition.title },
    description: `${definition.description} 无须用户预先选择库或提供成员 ID；缺少授权时宿主会请求授权。结果中的覆盖范围和部分失败必须如实说明。`,
    schema: knowledgeToolSchema(definition.id),
    sideEffect: 'none' as const,
    executionTimeoutMs: 90_000,
    async run(raw, run, signal, dispatch) {
      signal?.throwIfAborted();
      const { contexts, shared, revalidate } = await authorizeContexts({
        pool,
        permissions,
        run,
        capability: definition.id,
        domain: definition.domain,
        args: raw,
        ...(dispatch?.callId ? { callId: dispatch.callId } : {}),
        ...(signal ? { signal } : {})
      });

      if (definition.id === 'knowledge.sources.read') {
        const input = knowledgeSourceSchema.parse(raw);
        for (const context of contexts) {
          const actor: KnowledgeActor = {
            tenantId: context.tenantId,
            userId: context.id,
            permissions: []
          };
          let base: KnowledgeBase;
          try {
            base = await knowledge.get(actor, input.baseId);
          } catch {
            continue;
          }
          if (shared && base.visibility === 'private') continue;
          const row = await pool.query<{ id: string }>(
            "SELECT id FROM knowledge_documents WHERE tenant_id=$1 AND knowledge_base_id=$2 AND engine_document_id=$3 AND status<>'deleted'",
            [context.tenantId, base.id, input.engineDocumentId]
          );
          if (!row.rows[0]) throw new Error('knowledge_source_unavailable');
          const document = await knowledge.getDocument(actor, row.rows[0].id);
          const chunks = await knowledge.listChunks(actor, base.id, document.id, input.limit);
          signal?.throwIfAborted();
          const latest = await knowledge.get(actor, base.id);
          if (shared && latest.visibility !== 'tenant') throw new Error('permission_scope_changed');
          await revalidate();
          return {
            baseId: base.id,
            documentId: document.id,
            name: document.name,
            updatedAt: document.updatedAt,
            chunks,
            possiblyTruncated: chunks.length === input.limit
          };
        }
        throw new Error('knowledge_source_unavailable');
      }

      const input = knowledgeBaseSearchSchema.parse(raw);
      if (definition.id === 'knowledge.search' && !input.query)
        throw new Error('knowledge_query_required');
      // Apply current ACLs before paging, with one global bounded page across
      // all memberships. Explicit base IDs use the same discovery boundary.
      const page = await pool.query<{ id: string; tenant_id: string }>(
        `SELECT b.id,b.tenant_id FROM knowledge_bases b
        JOIN jsonb_to_recordset($1::jsonb) AS actor(tenant_id text,user_id text) ON actor.tenant_id=b.tenant_id
        WHERE (b.visibility='tenant' OR ($2::boolean=false AND b.visibility='private' AND b.owner_user_id=actor.user_id))
          AND ($3::text[] IS NULL OR b.id=ANY($3::text[]))
          AND ($4::text='' OR position(lower($4) in lower(b.name || ' ' || b.description))>0)
        ORDER BY b.created_at DESC,b.id DESC LIMIT $5 OFFSET $6`,
        [
          JSON.stringify(
            contexts.map((context) => ({ tenant_id: context.tenantId, user_id: context.id }))
          ),
          shared,
          input.baseIds ?? null,
          definition.id === 'knowledge.bases.search' ? input.query : '',
          input.limit + 1,
          input.offset
        ]
      );
      const more = page.rows.length > input.limit;
      const candidates: { base: KnowledgeBase; actor: KnowledgeActor }[] = [];
      for (const row of page.rows.slice(0, input.limit)) {
        const context = contexts.find((entry) => entry.tenantId === row.tenant_id)!;
        const actor: KnowledgeActor = {
          tenantId: context.tenantId,
          userId: context.id,
          permissions: []
        };
        const base = await knowledge.get(actor, row.id);
        if (shared && base.visibility !== 'tenant') throw new Error('permission_scope_changed');
        candidates.push({ base, actor });
      }
      if (definition.id === 'knowledge.bases.search') {
        await revalidate();
        return {
          items: candidates.map(({ base }) => ({
            id: base.id,
            name: base.name,
            description: base.description,
            status: base.status,
            searchable: knowledge.supportsRetrieval(base)
          })),
          nextOffset: more ? input.offset + input.limit : null,
          audienceRestricted: shared
        };
      }
      const results: Record<string, unknown>[] = [];
      const failures: { baseId: string; reason: string }[] = [];
      for (const { base, actor } of candidates) {
        signal?.throwIfAborted();
        if (!knowledge.supportsRetrieval(base)) {
          failures.push({ baseId: base.id, reason: 'index_unavailable' });
          continue;
        }
        try {
          const hits = await knowledge.retrieve(actor, base.id, {
            query: input.query,
            topK: 5,
            filter: {}
          });
          results.push(
            ...hits.map((hit) => ({
              baseId: base.id,
              baseName: base.name,
              engineDocumentId: hit.engineDocumentId,
              text: hit.text,
              score: hit.score,
              sourceRef: hit.sourceRef
            }))
          );
        } catch {
          failures.push({ baseId: base.id, reason: 'retrieval_failed' });
        }
      }
      signal?.throwIfAborted();
      for (const { base, actor } of candidates) {
        const latest = await knowledge.get(actor, base.id);
        if (shared && latest.visibility !== 'tenant') throw new Error('permission_scope_changed');
      }
      await revalidate();
      return {
        items: results,
        failures,
        searchedBaseIds: candidates.map(({ base }) => base.id),
        nextOffset: more ? input.offset + input.limit : null,
        coverage: '当前分页内的授权知识库；nextOffset 非空时可继续搜索后续库。',
        audienceRestricted: shared
      };
    }
  }));
}
