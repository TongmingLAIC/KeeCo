export interface ProjectCall {
  actor: { tenantId: string; userId: string };
  sessionId: string;
  signal?: AbortSignal;
}

export interface ProjectToolsPort {
  searchSessions(
    input: ProjectCall & { query: string; limit: number }
  ): Promise<Record<string, unknown>>;
}

export interface ProjectToolHost {
  projects?: ProjectToolsPort;
}
