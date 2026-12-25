export interface SessionHistoryFields {
  id?: string;
  title?: string;
  updatedAt?: string;
}

export type HistoryEntry = {
  [K in keyof SessionHistoryFields]?: SessionHistoryFields[K] | undefined;
};

export type SessionLifecycle = 'open' | 'archived' | 'tombstoned';

export interface SessionSummary extends SessionHistoryFields {
  preview?: string;
  inputPreview?: string;
  liveRun?: { runId: string; status: string } | null;
  externalAgent?: import('@keeco/contracts').NativeAgentSource;
  externalHistoryOnly?: boolean;
  projectId?: string | null;
  id: string;
  title: string;
  lifecycle: SessionLifecycle;
  revision: number;
  mainRunId: string | null;
  createdAt: string;
  updatedAt: string;
}
