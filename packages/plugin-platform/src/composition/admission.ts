import { createHash } from 'node:crypto';
import type { CompositionPublicationStore } from './publication.js';

/** API and Worker use one durable pointer for the same execution workspace. */
export function executionCompositionScope(tenantId: string, workspaceId: string): string {
  if (!tenantId || !workspaceId) throw new Error('Execution composition scope is invalid');
  const digest = createHash('sha256')
    .update(JSON.stringify([tenantId, workspaceId]))
    .digest('hex');
  return `execution:${digest}`;
}

/**
 * Static first-party profiles have no retained executable-byte proof. They may
 * continue serving an unpublished workspace, but must not consume a published
 * revision until a node has prepared and acknowledged that exact revision.
 */
export async function assertUnpublishedComposition(
  store: Pick<CompositionPublicationStore, 'head'>,
  scope: string
): Promise<void> {
  const head = await store.head(scope);
  if (head.publicationId !== null)
    throw new Error(
      `Published composition ${head.publicationId} is not prepared on this execution node`
    );
}
