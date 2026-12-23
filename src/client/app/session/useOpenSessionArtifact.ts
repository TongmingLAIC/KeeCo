import { useSessionApi } from './SessionAccess';
import { useCallback, useEffect, useRef } from 'react';
import type { SessionDocumentFile } from '@keeco/shared/pluginUI/sessionDocuments';

export type OpenSessionArtifact = (
  resourceId: string,
  versionRef: string,
  mode?: 'snapshot'
) => void;

/** Resolve the delivered resource to its authoritative document, never import a copy. */
export function useOpenSessionArtifact(options: {
  sessionId?: string;
  scope: string;
  revoked: boolean;
  isCurrent: () => boolean;
  openDocument: (file: SessionDocumentFile) => boolean | Promise<boolean>;
  openSnapshot: (resourceId: string, versionRef: string) => void;
  onError: (message: string) => void;
}): OpenSessionArtifact {
  const { describeSessionResource } = useSessionApi();

  const latest = useRef(options);
  latest.current = options;
  const sequence = useRef(0);
  useEffect(
    () => () => {
      sequence.current++;
    },
    []
  );
  return useCallback(async (resourceId, versionRef, mode) => {
    const current = latest.current;
    const request = ++sequence.current;
    const valid = () =>
      request === sequence.current &&
      current.scope === latest.current.scope &&
      !latest.current.revoked &&
      current.isCurrent();
    if (!current.sessionId || !valid()) return;
    current.onError('');
    if (mode === 'snapshot') {
      current.openSnapshot(resourceId, versionRef);
      return;
    }
    try {
      const description = await describeSessionResource(current.sessionId, resourceId, versionRef);
      if (!valid()) return;
      if (description.documentId) {
        // The editor separately authorizes access to the current document.
        // A rejected open must not silently substitute an old snapshot.
        await current.openDocument({
          documentId: description.documentId,
          name: description.name || '文档'
        });
      } else current.openSnapshot(resourceId, versionRef);
    } catch {
      if (valid()) current.onError('无法打开这份文件，请检查文件权限后重试。');
    }
  }, []);
}
