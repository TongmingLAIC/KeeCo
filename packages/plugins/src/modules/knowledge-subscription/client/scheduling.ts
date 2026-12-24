import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';

type Resource = { provider: string; id: string };
export interface AutomationRun {
  id: string;
  taskId: string;
  taskName?: string;
  sessionId?: string;
  agentExecutionId?: string;
  scheduledAt: string;
  finishedAt?: string;
  status: string;
}
export interface AutomationTask {
  id: string;
  name: string;
  prompt: string;
  resources?: readonly Resource[];
  schedule: { timezone?: string };
  enabled: boolean;
  nextDueAt?: string;
  version?: number;
  definitionDigest?: string;
}
type Read<T> = {
  data?: T[] | undefined;
  isError: boolean;
  isLoading: boolean;
  refetch(): Promise<unknown>;
};
type Write<T> = { mutate(input: T): void; isPending: boolean } & (
  { isError: true; error: Error } | { isError: false }
);
export interface Scheduling {
  useTasks(enabled: boolean): Read<AutomationTask>;
  useRuns(taskId?: string): Read<AutomationRun>;
  useResourceChoices(enabled: boolean): Read<{ ref: Resource }>;
  useSetEnabled(): Write<{
    id: string;
    enabled: boolean;
    expectedVersion?: number | undefined;
    expectedDefinitionDigest?: string | undefined;
  }>;
  useCreate(done: () => void): Write<{
    name: string;
    prompt: string;
    resources: Resource[];
    permission: 'request_approval';
    source: 'manual';
    enabled: boolean;
    schedule: { kind: 'weekly' | 'daily'; weekdays?: number[]; time: string; timezone: string };
    idempotencyKey: string;
  }>;
  frequency(task: AutomationTask): string;
  settingsHref(id: string): string;
  runLabel(run: AutomationRun): string;
  resourceChoicesKey: string;
}
export const scheduling = optionalWorkspaceService<Scheduling>('automation.scheduling');
