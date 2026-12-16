import type { EngineValue, StorageEngine } from '@keeco/storage';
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
  readonly engine: StorageEngine;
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
  const { engine, permissions, knowledge } = options;
  return knowledgeCapabilityDefinitions.map((definition) => ({
    id: definition.id,
    activity: definition.id === 'knowledge.sources.read' ? 'resourceRead' : 'knowledge',
    display: { provider: definition.domain, operation: definition.title },
    description: `${definition.description} 无须用户预先选择库或提供成员 ID；缺少授权时宿主会请求授权。结果中的覆盖范围和部分失败必须如实说明。`,
    schema: knowledgeToolSchema(definition.id),
    sideEffect: 'none' as const,
    parallelRead: true as const,
    executionTimeoutMs: 90_000,
    async run(raw, run, signal, dispatch) {
      signal?.throwIfAborted();
      const { contexts, shared, revalidate } = await authorizeContexts({
        engine,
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
          const row = await engine.query(
            "SELECT id FROM knowledge_documents WHERE tenant_id=? AND knowledge_base_id=? AND engine_document_id=? AND status<>'deleted'",
            [context.tenantId, base.id, input.engineDocumentId]
          );
          if (!row.rows[0]) throw new Error('knowledge_source_unavailable');
          const document = await knowledge.getDocument(actor, String(row.rows[0]['id']));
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
      const params: EngineValue[] = [];
      const scopes = contexts.map((context) => {
        params.push(context.tenantId, shared ? 1 : 0, context.id);
        return "(b.tenant_id=? AND (b.visibility='tenant' OR (?=0 AND b.visibility='private' AND b.owner_user_id=?)))";
      });
      const filters = [`(${scopes.join(' OR ')})`];
      if (input.baseIds) {
        filters.push(`b.id IN (${input.baseIds.map(() => '?').join(',')})`);
        params.push(...input.baseIds);
      }
      const named = definition.id === 'knowledge.bases.search' ? input.query : '';
      if (named) {
        filters.push("LOWER(b.name || ' ' || b.description) LIKE ? ESCAPE '\\'");
        params.push(`%${named.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`);
      }
      const page =
        scopes.length && input.baseIds?.length !== 0
          ? await engine.query(
              `SELECT b.id,b.tenant_id FROM knowledge_bases b WHERE ${filters.join(' AND ')}
               ORDER BY b.created_at DESC,b.id DESC LIMIT ? OFFSET ?`,
              [...params, input.limit + 1, input.offset]
            )
          : { rows: [] };
      const more = page.rows.length > input.limit;
      const candidates: { base: KnowledgeBase; actor: KnowledgeActor }[] = [];
      for (const row of page.rows.slice(0, input.limit)) {
        const context = contexts.find((entry) => entry.tenantId === row['tenant_id'])!;
        const actor: KnowledgeActor = {
          tenantId: context.tenantId,
          userId: context.id,
          permissions: []
        };
        const base = await knowledge.get(actor, String(row['id']));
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
