import type { SqliteDatabase } from '@keeco/storage';
import type { RunRecord } from '@keeco/agent-runtime';
import type { Page } from 'playwright';
import type { PluginEngineCall } from '@keeco/plugin-platform/composition/portable';

export interface MountedWorkflow {
  run(
    call: PluginEngineCall,
    page: Page,
    check: () => Promise<void>,
    resume?: () => Promise<unknown>
  ): Promise<unknown>;
  dispose(): Promise<void>;
}
export interface WorkflowService {
  state(tenant: string, user: string, session: string, run: string, call: string): Promise<unknown>;
  mount(files: readonly { path: string; bytes: Uint8Array }[]): Promise<MountedWorkflow>;
  handback(
    tenant: string,
    user: string,
    resource: string,
    fence: number,
    execute?: boolean
  ): Promise<{ sessionId: string; installationId: string; controlVersion: number } | undefined>;
  requestTakeover(tenant: string, user: string, resource: string): Promise<void>;
  prepareHandback(tenant: string, user: string, resource: string, fence: number): Promise<boolean>;
  isHandbackPrepared(
    tenant: string,
    user: string,
    resource: string,
    fence: number
  ): Promise<boolean>;
  locateWaitingForm(
    tenant: string,
    user: string,
    session: string,
    resource: string,
    node: string,
    handoff: string
  ): Promise<boolean>;
}
export interface BrowserWorkflow {
  open(db: SqliteDatabase, root: string): Promise<WorkflowService>;
  defer?(
    run: RunRecord,
    history: (
      tools: readonly string[]
    ) => Promise<readonly { tool: string; arguments: Record<string, unknown> }[]>
  ): Promise<string | undefined>;
}
