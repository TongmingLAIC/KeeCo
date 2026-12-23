import { createContext, useContext, type ComponentType } from 'react';

export interface SessionDirectoryHost {
  readSession(
    id: string,
    signal?: AbortSignal
  ): Promise<{
    id: string;
    projectId?: string | null;
    revision: number;
  }>;
  renameSession(id: string, input: { title: string; expectedRevision: number }): Promise<void>;
  deleteSession(id: string, expectedRevision: number): Promise<void>;
  changed(id: string): void;
  HighlightsList: ComponentType<{
    scope: { kind: 'personal' } | { kind: 'session' | 'project'; id: string };
  }>;
}

export const SessionDirectoryContext = createContext<SessionDirectoryHost | null>(null);

export function useSessionDirectory() {
  const host = useContext(SessionDirectoryContext);
  if (!host) throw new Error('Missing session directory provider');
  return host;
}
