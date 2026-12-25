import type { CapabilityProjectSeed } from '@keeco/shared/pluginUI/sessionWorkspace';
import { apiCommand } from '@keeco/shared/api';

export type Fields = Record<string, unknown>;
type Place = { path?: string; line?: number; column?: number };
export interface CapabilityRun {
  id: string;
  sessionId?: string;
  createdAt: string;
  operation: string;
  input: Fields;
  ok: boolean;
  output?: unknown;
  error?: Place & { message: string; excerpt?: string; origin?: string };
  logs: { level: string; text: string }[];
  http: {
    method: string;
    url: string;
    status: number;
    bytes: number;
    durationMs: number;
    text?: string;
  }[];
  durationMs: number;
}
export interface Contract {
  id: string;
  title: string;
  description: string;
  effect: 'none' | 'idempotent' | 'external-unknown';
  input: Fields;
  output: Fields;
}
export interface CapabilityCheck {
  ok: boolean;
  isolated: boolean;
  problems: (Place & { severity: 'error' | 'warning'; subject: string; message: string })[];
  project: null | {
    name: string;
    title: string;
    version: string;
    network: string[];
    operations: Contract[];
    skills: { name: string; path: string; description: string }[];
    cases: { name: string; operation: string; path: string; line: number; input: Fields }[];
  };
  recent: CapabilityRun[];
  trials: string[];
}
export interface CaseResult {
  name: string;
  ok: boolean;
  reason?: string;
  run: CapabilityRun;
}

export function capabilityApi(projectId: string) {
  return {
    init: (name: string, description: string, source?: CapabilityProjectSeed['source']) =>
      apiCommand<CapabilityCheck>(
        `/api/v1/projects/${encodeURIComponent(projectId)}/capability/init`,
        { name, description, ...(source ? { source } : {}) }
      ),
    check: (signal: AbortSignal) =>
      apiCommand<CapabilityCheck>(
        `/api/v1/projects/${encodeURIComponent(projectId)}/capability/check`,
        {},
        { signal }
      ),
    run: (operation: string, input: Fields, allowedOrigins: string[], signal: AbortSignal) =>
      apiCommand<{ run: CapabilityRun }>(
        `/api/v1/projects/${encodeURIComponent(projectId)}/capability/run`,
        { operation, input, allowedOrigins },
        { signal }
      ),
    test: (name: string | undefined, signal: AbortSignal) =>
      apiCommand<{ results: CaseResult[] }>(
        `/api/v1/projects/${encodeURIComponent(projectId)}/capability/test`,
        { name },
        { signal }
      ),
    save: (runId: string, name: string) =>
      apiCommand<{ saved: string[] }>(
        `/api/v1/projects/${encodeURIComponent(projectId)}/capability/save`,
        { runId, name }
      ),
    trial: (sessionId: string, enabled: boolean, allowedOrigins: string[]) =>
      apiCommand<{ enabled: boolean }>(
        `/api/v1/projects/${encodeURIComponent(projectId)}/capability/trial`,
        { sessionId, enabled, allowedOrigins }
      )
  };
}
