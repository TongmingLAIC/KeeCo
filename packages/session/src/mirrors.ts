import type { Pool } from 'pg';
import { readHistoricalContext } from './historical-context.js';
import type { SessionActorRef } from './admission.js';
import type { SessionResources } from './resources.js';

export const createSessionCallProvenance =
  (pool: Pool) =>
  async (
    scope: { tenantId: string },
    sessionId: string,
    callId: string
  ): Promise<{ sourceInputSeq: number; answeringInputSeq?: number } | null> => {
    const source = await pool.query<{
      input: { sessionContext?: { sourceInputSeq?: number; answeringInputSeq?: number } };
    }>(
      `SELECT r.input FROM agent_runs r WHERE r.tenant_id=$1 AND r.session_id=$2 AND (
      EXISTS (SELECT 1 FROM agent_calls c WHERE c.run_id=r.id AND c.id=$3)
      OR EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id=r.id AND c.call_id=$3))`,
      [scope.tenantId, sessionId, callId]
    );
    const context = source.rows[0]?.input.sessionContext;
    return context?.sourceInputSeq
      ? {
          sourceInputSeq: context.sourceInputSeq,
          ...(context.answeringInputSeq ? { answeringInputSeq: context.answeringInputSeq } : {})
        }
      : null;
  };

/** Repair from the document owner's committed revisions, not callback success. */
export async function reconcileSessionDocumentVersions(options: {
  pool: Pool;
  resources: SessionResources;
  limit?: number;
}): Promise<number> {
  const pending = await options.pool.query<{
    tenant_id: string;
    session_id: string;
    resource_id: string;
    version_ref: string;
    document_id: string;
    version: number;
    content_digest: string;
    owner_user_id: string;
  }>(
    `SELECT l.tenant_id,l.session_id,l.resource_id,l.version_ref,r.document_id,r.version,
      r.content_digest,r.owner_user_id
    FROM session_resource_links l JOIN document_revisions r
      ON l.tenant_id=r.tenant_id AND l.resource_id='document:' || r.document_id
    WHERE l.unlinked_at IS NULL AND l.source_input_seq IS NOT NULL
      AND EXISTS (SELECT 1 FROM sessions s WHERE s.id=l.session_id AND keeco_owns_execution(s.execution_scope))
      AND l.version_ref ~ '^v[1-9][0-9]{0,15}$'
      AND r.version = 1 + CASE WHEN l.version_ref ~ '^v[1-9][0-9]{0,15}$' THEN substring(l.version_ref FROM 2)::bigint ELSE NULL END
      AND (NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=l.session_id
        AND e.source_kind='document' AND e.source_event_id='resource:' || l.id || ':supersedes:v' || r.version)
        OR (l.relation='artifact_delivery' AND NOT EXISTS (
          SELECT 1 FROM session_resource_links successor
          WHERE successor.tenant_id=l.tenant_id AND successor.session_id=l.session_id
            AND successor.resource_id=l.resource_id AND successor.version_ref='v' || r.version
            AND successor.relation='artifact_delivery' AND successor.audience=l.audience
            AND successor.source_input_seq=l.source_input_seq
            AND successor.answering_input_seq IS NOT DISTINCT FROM l.answering_input_seq
            AND (successor.unlinked_at IS NOT NULL OR EXISTS (
              SELECT 1 FROM session_events delivered WHERE delivered.session_id=l.session_id
                AND delivered.type='artifact.available'
                AND delivered.payload->>'linkId'=successor.id)))))
    ORDER BY r.created_at,l.session_id,r.version LIMIT $1`,
    [Math.min(1000, Math.max(1, options.limit ?? 100))]
  );
  for (const row of pending.rows) {
    await options.resources.projectCommittedVersion({ tenantId: row.tenant_id }, row.session_id, {
      resourceId: row.resource_id,
      previousVersionRef: row.version_ref,
      versionRef: `v${row.version}`,
      digest: `sha256:${row.content_digest}`,
      actor: { type: 'human', id: row.owner_user_id },
      receiptRef: `document-revision:${row.document_id}@v${row.version}:${row.content_digest}`
    });
  }
  return pending.rows.length;
}

export const createSessionForkContextReader =
  (pool: Pool): NonNullable<import('./fork.js').SessionForkOptions['contextReader']> =>
  async (scope, sessionId, reference, throughSeq, position) => {
    const rows = await pool.query<{
      context: {
        sourceInputSeq?: number;
        sections: NonNullable<import('./domain.js').SessionRecord['forkOrigin']>['context'];
      };
    }>(
      `SELECT r.input->'sessionContext' AS context FROM agent_runs r JOIN session_events e
        ON e.session_id=r.session_id AND e.type='context.snapshot' AND e.payload->>'runId'=r.id
      WHERE r.tenant_id=$1 AND r.session_id=$2 AND r.input->'sessionContext'->>'digest'=$3
        AND e.seq<=$4 ORDER BY e.seq DESC LIMIT 1`,
      [scope.tenantId, sessionId, reference.replace(/^sha256:/, ''), throughSeq]
    );
    const snapshot = rows.rows[0]?.context;
    if (
      !snapshot ||
      snapshot.sourceInputSeq == null ||
      snapshot.sourceInputSeq < position.historyFromInputSeq ||
      !Array.isArray(snapshot.sections) ||
      JSON.stringify(snapshot.sections).length > 60_000
    )
      return null;
    return readHistoricalContext(snapshot.sections);
  };

/**
 * US11 composition adapters: they translate facts from the still-live
 * collaboration / document services into session-authority rows. These are
 * MIGRATION-TIME projections — the collaboration-side write paths they watch
 * retire with the package, and nothing here creates a new
 * collaboration row or an outer run. Both adapters skip honestly when the
 * binding is absent: an unbound collaboration or an unlinked document is
 * 'skipped', never an error that fails the verified save that fired them.
 */

/** Structural match of the collaboration-side SessionResourceMirror port. */
export interface CollaborationResourceMirrorInput {
  collaborationId: string;
  actorType: 'human' | 'agent' | 'service';
  actorId: string;
  relation: 'message_reference' | 'working_set' | 'execution_read' | 'artifact_delivery';
  resourceId: string;
  versionRef: string;
  digest: string;
  sourceRef: string;
  reason?: string;
}

export interface CollaborationSessionResourceMirrorOptions {
  readonly pool: Pool;
  /**
   * Lazy: the composition root builds collaboration services before the
   * session block; null (not yet composed / no database) skips honestly.
   */
  readonly resources: () => SessionResources | null;
}

export function createCollaborationSessionResourceMirror(
  options: CollaborationSessionResourceMirrorOptions
): {
  mirrorResource(input: CollaborationResourceMirrorInput): Promise<{
    outcome: 'mirrored' | 'duplicate' | 'skipped';
    detail?: string;
  }>;
} {
  return {
    async mirrorResource(input) {
      const resources = options.resources();
      if (!resources) return { outcome: 'skipped', detail: 'session_resources_unwired' };
      // Resolve the retired handle through the canonical alias registry.
      const bound = await options.pool.query<{ session_id: string; tenant_id: string }>(
        `SELECT session_id, tenant_id FROM session_aliases
         WHERE source_kind = 'collaboration' AND source_id = $1`,
        [input.collaborationId]
      );
      const row = bound.rows[0];
      if (!row) return { outcome: 'skipped', detail: 'collaboration_unbound' };
      const actor: SessionActorRef =
        input.actorType === 'service'
          ? { type: 'service', id: input.actorId }
          : { type: input.actorType, id: input.actorId };
      const linked = await resources.link({ tenantId: row.tenant_id }, actor, row.session_id, {
        relation: input.relation,
        resourceId: input.resourceId,
        versionRef: input.versionRef,
        sourceRef: input.sourceRef,
        audience: 'members'
      });
      if (linked.outcome === 'refused') {
        // The caller must observe failure and decide how to retry.
        throw new Error(`session_resource_link_refused: ${linked.code}`);
      }
      return linked.outcome === 'duplicate' ? { outcome: 'duplicate' } : { outcome: 'mirrored' };
    }
  };
}

export interface DocumentVersionPropagationOptions {
  readonly pool: Pool;
  /** Lazy — see createCollaborationSessionResourceMirror. */
  readonly resources: () => SessionResources | null;
  /** Upper bound on sessions propagated per commit; default 50. */
  readonly limit?: number;
}

/**
 * Office onHumanVersionCommitted adapter (US09 deferral wired in US11): a
 * confirmed human version supersedes the previous one in every session that
 * holds the document — the typed relation flips dependent verifications to
 * 'stale' and advances linked artifacts, exactly the propagation the office
 * service itself must never block on. The relation is recorded by the
 * real owner receipt; an existing resource relation supplies its audience
 * and input provenance. It grants no new member or resource authority.
 */
export function createDocumentVersionPropagation(
  options: DocumentVersionPropagationOptions
): (commit: {
  documentId: string;
  previousVersion: number;
  version: number;
  digest: string;
  actor: { tenantId: string; userId: string };
  receiptRef: string;
  partial: boolean;
}) => Promise<void> {
  const limit = options.limit ?? 50;
  return async (commit) => {
    const resources = options.resources();
    if (!resources) return;
    const resourceId = `document:${commit.documentId}`;
    const holders = await options.pool.query<{ session_id: string; tenant_id: string }>(
      `SELECT DISTINCT session_id, tenant_id FROM session_resource_links
       WHERE resource_id = $1 AND unlinked_at IS NULL
       ORDER BY session_id
       LIMIT $2`,
      [resourceId, limit]
    );
    for (const row of holders.rows) {
      if (row.tenant_id !== commit.actor.tenantId) continue;
      await resources.projectCommittedVersion({ tenantId: row.tenant_id }, row.session_id, {
        resourceId,
        previousVersionRef: `v${commit.previousVersion}`,
        versionRef: `v${commit.version}`,
        digest: commit.digest.startsWith('sha256:') ? commit.digest : `sha256:${commit.digest}`,
        actor: { type: 'human', id: commit.actor.userId },
        receiptRef: commit.receiptRef
      });
    }
  };
}
