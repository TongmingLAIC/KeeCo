import { lazy, type ReactNode } from 'react';
import {
  SessionDirectoryContext,
  type SessionDirectoryHost
} from '@keeco/shared/pluginUI/sessionDirectory';
import { deleteSession, getSessionDetail, renameSession } from '../session/sessionApi';
import { announceSessionMetadataChanged } from './sessionMetadata';

export const sessionDirectory: SessionDirectoryHost = {
  async readSession(...args) {
    const { session } = await getSessionDetail(...args);
    return { id: session.id, projectId: session.projectId, revision: session.revision };
  },
  async renameSession(id, input) {
    await renameSession(id, input);
  },
  async deleteSession(id, expectedRevision) {
    await deleteSession(id, expectedRevision);
  },
  changed: announceSessionMetadataChanged,
  HighlightsList: lazy(() =>
    import('../session/HighlightsList').then((m) => ({ default: m.HighlightsList }))
  )
};

export function SessionDirectoryProvider({ children }: { children: ReactNode }) {
  return (
    <SessionDirectoryContext.Provider value={sessionDirectory}>
      {children}
    </SessionDirectoryContext.Provider>
  );
}
