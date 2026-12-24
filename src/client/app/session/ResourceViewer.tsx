import { useCallback, type ReactNode } from 'react';
import type { ResourceDescription, ResourceViewerOwner } from '@keeco/client-ui';
import { ApplicationSlot } from '../plugins/runtime';
import { useSessionApi } from './SessionAccess';
import { artifactKind } from '@keeco/shared/domain/artifactPayload';

/** Owns the pinned resource binding and its authorized read capabilities. */
export function ResourceViewer({
  sessionId,
  resourceId,
  versionRef,
  description,
  mode = 'preview',
  fallback = null
}: {
  sessionId: string;
  resourceId: string;
  versionRef: string;
  description: ResourceDescription;
  mode?: 'preview' | 'source';
  fallback?: ReactNode;
}) {
  const { readSessionResourceSnapshot } = useSessionApi();
  const kind = artifactKind(description.name, description.mediaType);
  const readSnapshot = useCallback<ResourceViewerOwner['readSnapshot']>(
    async (operation, target, signal) => {
      const view = await readSessionResourceSnapshot(
        sessionId,
        resourceId,
        versionRef,
        kind,
        operation,
        target,
        signal
      );
      signal?.throwIfAborted();
      return view;
    },
    [sessionId, resourceId, versionRef, kind, readSessionResourceSnapshot]
  );
  return (
    <ApplicationSlot
      name="resource.viewer"
      key={JSON.stringify([sessionId, resourceId, versionRef, description.digest])}
      entryKey={kind}
      owner={{
        sessionId,
        resourceId,
        versionRef,
        description,
        mode,
        readOnly: true,
        fallback,
        readSnapshot
      }}
      fallback={fallback}
    />
  );
}
