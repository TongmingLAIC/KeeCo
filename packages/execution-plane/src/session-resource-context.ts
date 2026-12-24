import {
  contentVisible,
  type ReadingPosition,
  type SessionResources
} from '@keeco/session/portable';

/** Authorized artifact locators for later turns, independent of tool-history presentation. Metadata comes from the resource owner; it is neither
 * a new tool result nor permission to access that resource. */
export async function readSessionArtifactContext(input: {
  resources: Pick<SessionResources, 'list' | 'describe'>;
  scope: { tenantId: string };
  actor: { type: 'human'; id: string };
  sessionId: string;
  position: ReadingPosition;
  beforeInputSeq: number;
}): Promise<string | null> {
  const links = await input.resources.list(input.scope, input.actor, input.sessionId, {
    relation: 'artifact_delivery',
    activeOnly: true
  });
  if (!Array.isArray(links)) throw new Error('Session artifact context is no longer authorized');
  const seen = new Set<string>();
  const references: Record<string, unknown>[] = [];
  for (const link of [...links].sort((a, b) => b.linkedAt.localeCompare(a.linkedAt))) {
    if (
      link.unlinkedAt !== null ||
      link.relation !== 'artifact_delivery' ||
      (link.sourceInputSeq !== undefined && link.sourceInputSeq >= input.beforeInputSeq) ||
      !contentVisible(
        { ...input.position, audience: 'members' },
        link.audience,
        link.sourceInputSeq ?? null
      ) ||
      seen.has(link.resourceId)
    )
      continue;
    seen.add(link.resourceId);
    const version = await input.resources.describe(
      input.scope,
      input.actor,
      input.sessionId,
      link.resourceId,
      link.versionRef
    );
    if (!version) continue;
    const reference = {
      resourceId: link.resourceId,
      versionRef: link.versionRef,
      digest: version.digest,
      ...(version.name ? { name: version.name } : {}),
      ...(version.documentId ? { documentId: version.documentId } : {}),
      ...(version.documentVersion ? { documentVersion: version.documentVersion } : {})
    };
    references.push(reference);
  }
  return references.length
    ? JSON.stringify({ artifactReferences: references, omittedReferenceCount: 0 })
    : null;
}
