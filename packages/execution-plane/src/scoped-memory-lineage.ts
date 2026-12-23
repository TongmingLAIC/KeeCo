import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import type { AgentInputGuard } from '@keeco/agent-context';
import type { RunStore } from '@keeco/agent-runtime';
import {
  memoryMaterialDigest,
  parseResourceMemoryMaterials,
  type ResourceMemoryProvider
} from '@keeco/memory';

/** Conversation history is a record of what happened, not a pinned memory.
 * Recheck resource access; changing current content does not invalidate a conversation.
 * Execution receipts stay intact.
 * The current-source reader is injected by the composition layer — the same
 * logical source owner the run adopted from, never a self-made provider. */
export function scopedMemoryLineageGuard(
  pool: Pool,
  runs: RunStore,
  memory: ResourceMemoryProvider | null
): AgentInputGuard {
  return {
    id: 'keeco.memory-lineage',
    version: '1',
    async validate(request) {
      if (!request.principal) return;
      const run = await runs.getWorkingIdentity?.(request.runId);
      if (
        !run ||
        run.status !== 'running' ||
        !isDeepStrictEqual(run.input.principal, request.principal) ||
        !isDeepStrictEqual(run.binding?.principal, request.principal) ||
        request.scope?.tenantId !== run.tenantId ||
        request.scope.workspaceId !== run.workspaceId ||
        request.sessionId !== run.input.sessionContext?.sessionId
      )
        throw new Error('memory_lineage_destination_denied');
      if (run.input.sessionContext && !(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('memory_lineage_destination_denied');
      const prior = await pool.query<{ content: string; digest: string }>(
        `WITH related AS (
          SELECT id,execution_kind FROM agent_runs WHERE tenant_id=$2 AND workspace_id=$3
          AND (id=$1 OR ($4::text IS NOT NULL AND session_id=$4))
        ), adoptions AS (
          SELECT c.input#>'{context,pack,references}' AS assembly FROM agent_calls c JOIN related r ON r.id=c.run_id
          WHERE COALESCE(r.execution_kind,'legacy')='legacy' AND c.kind='model' AND c.status='succeeded'
          UNION ALL
          SELECT e.value->'value' AS assembly FROM agent_call_correlations c JOIN related r ON r.id=c.run_id
          CROSS JOIN LATERAL jsonb_array_elements(COALESCE(c.intent#>'{request,contextEvidence}','[]'::jsonb)) e
          WHERE r.execution_kind='harness' AND c.kind='model' AND c.dispatch_state='completed'
          AND c.receipt->>'outcome'='succeeded' AND e.value->>'kind'='keeco.references'
        )
        SELECT ref.value->>'content' AS content,ref.value->>'digest' AS digest FROM adoptions a
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(a.assembly->'references','[]'::jsonb)) ref
        WHERE ref.value->>'id'='keeco.core-memory' AND coalesce(ref.value->>'content','')<>''`,
        [run.id, run.tenantId, run.workspaceId, run.input.sessionContext?.sessionId ?? null]
      );
      if (!prior.rows.length) return;
      if (!memory) throw new Error('memory_lineage_source_denied');
      const current = await memory.readMaterials({
        tenantId: run.tenantId,
        userId: request.principal.subject.id,
        sessionId: request.sessionId ?? null,
        runId: run.id,
        ...(request.principal.delegatedBy ? { delegated: true } : {}),
        ...(request.signal ? { signal: request.signal } : {})
      });
      const available = new Map(
        current.materials.map((item) => [
          JSON.stringify([
            item.source.provider,
            item.source.resourceType,
            item.source.id,
            item.source.part
          ]),
          item.source
        ])
      );
      for (const exposure of prior.rows) {
        if (memoryMaterialDigest(exposure.content) !== exposure.digest)
          throw new Error('memory_lineage_integrity_invalid');
        const recorded = parseResourceMemoryMaterials(JSON.parse(exposure.content));
        if (
          recorded.scope.tenantId !== run.tenantId ||
          recorded.scope.userId !== request.principal.subject.id ||
          recorded.scope.sessionId !== (request.sessionId ?? null)
        )
          throw new Error('memory_lineage_origin_denied');
        if (memory.authorizeHistory) {
          if (
            !(await memory.authorizeHistory(
              {
                tenantId: run.tenantId,
                userId: request.principal.subject.id,
                sessionId: request.sessionId ?? null,
                runId: run.id,
                ...(request.principal.delegatedBy ? { delegated: true } : {}),
                ...(request.signal ? { signal: request.signal } : {})
              },
              recorded
            ))
          )
            throw new Error('memory_lineage_source_denied');
          continue;
        }
        for (const item of recorded.materials) {
          const source = item.source;
          // Review 2026-10-09 #3: match by the neutral identity the materials
          // contract defines — the full provider/resourceType/id/part
          // composite, the same dedupe key parseResourceMemoryMaterials uses.
          // A replacement memory implementation keeps its history valid under
          // its OWN provider name; it must never have to impersonate
          // 'keeco.memory', and a same-id different-part source is not the
          // same source.
          const now = available.get(
            JSON.stringify([source.provider, source.resourceType, source.id, source.part])
          );
          if (!now || now.revision !== source.revision || now.digest !== source.digest)
            throw new Error(
              'memory_history_changed: 历史回复使用的记忆已修改、停用或删除，请在不携带旧历史的新任务中继续。'
            );
        }
      }
      request.signal?.throwIfAborted();
      if (!isDeepStrictEqual(await runs.getWorkingIdentity?.(run.id), run))
        throw new Error('memory_lineage_run_changed');
    }
  };
}
