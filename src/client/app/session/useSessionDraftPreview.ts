import { useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { loadSessionAttachmentRefs, loadSessionDraft } from './sessionDraft';

export function useSessionDraftPreview(id: string) {
  const { user, status } = useAuth();
  const { key } = useLocation();
  const owner = status === 'authenticated' ? user?.id : undefined;
  // The workspace may retain the home view while a different conversation saves its draft.
  return useMemo(() => {
    if (!owner) return;
    const scope = `session:${id}` as const;
    return (
      loadSessionDraft(owner, scope).trim().replace(/\s+/g, ' ') ||
      loadSessionAttachmentRefs(owner, scope)[0]?.name
    );
  }, [owner, id, key]);
}
