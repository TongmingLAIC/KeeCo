import type { ProjectActor } from '@keeco/session';
import type {
  ProjectExecutionRecord as CodeExecutionRecord,
  ProjectEnvironmentCache,
  ProjectEnvironmentRecord,
  ProjectEnvironmentReview,
  ProjectExecutionQuery,
  ProjectExecutionReview
} from '@keeco/contracts';
import type { ProjectDependencySnapshot } from './sandbox.js';
import type { CodeSnapshot } from './local-files.js';
type SourceCheckIssue = {
  reason: 'missing-full' | 'failed' | 'stale' | 'unknown' | 'inputs';
  executionId?: string;
};
export interface LocalCodeExecution {
  run(input: {
    actor: ProjectActor;
    projectId: string;
    sessionId: string;
    runId: string;
    callId: string;
    command: string[];
    cwd?: string;
    sourcePaths?: string[];
    verifyBehavior?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    validate: () => Promise<void>;
  }): Promise<CodeExecutionRecord>;
  sessionCheckpoint(
    actor: ProjectActor,
    rootId: string,
    sessionId: string,
    additional?: {
      edits: number;
      commands: number;
      folderRevision?: number;
    }
  ): Promise<{
    edits: {
      status: string;
      version?: number;
      runId: string;
      callId: string;
      path: string;
    }[];
    commands: {
      executionId: string;
      runId: string;
      status: string;
      exitCode: import('@keeco/storage').SqliteValue | undefined;
    }[];
  }>;
  verifyTestedSource(
    actor: ProjectActor,
    rootId: string,
    sessionId: string,
    runId: string,
    required?: boolean
  ): Promise<boolean>;
  reviewTestedSource(
    actor: ProjectActor,
    rootId: string,
    sessionId: string,
    runId: string,
    required?: boolean
  ): Promise<{
    ok: boolean;
    issues: SourceCheckIssue[];
    verifiedExecutionIds: string[];
  }>;
  review(
    actor: ProjectActor,
    projectId: string,
    input?: ProjectExecutionQuery
  ): Promise<ProjectExecutionReview>;
}
export interface LocalProjectChanges {
  observe(
    actor: ProjectActor,
    projectId: string
  ): Promise<{
    state: 'unavailable' | 'starting' | 'watching';
    revision: string | null;
  }>;
}
export interface LocalProjectEnvironments {
  cache(actor: ProjectActor, projectId: string): Promise<ProjectEnvironmentCache>;
  clear(actor: ProjectActor, projectId: string): Promise<ProjectEnvironmentCache>;
  cancel(
    actor: ProjectActor,
    projectId: string,
    id: string
  ): Promise<{
    requested: boolean;
  }>;
  start(
    actor: ProjectActor,
    projectId: string,
    body: {
      root?: string | undefined;
      expectedDigest: string;
      commandKey: string;
    }
  ): Promise<ProjectEnvironmentRecord>;
  review(
    actor: ProjectActor,
    projectId: string,
    query?: {
      root?: string | undefined;
    }
  ): Promise<ProjectEnvironmentReview>;
  prepare(input: {
    actor: ProjectActor;
    projectId: string;
    runId: string;
    callId: string;
    root?: string;
    expectedDigest: string;
    signal?: AbortSignal;
    validate(): Promise<void>;
  }): Promise<ProjectEnvironmentRecord>;
  forCommand(
    actor: ProjectActor,
    projectId: string,
    cwd: string,
    snapshot: CodeSnapshot
  ): Promise<ProjectDependencySnapshot | undefined>;
}
declare module '@keeco/cordis' {
  interface Context {
    workspaceExecution: LocalCodeExecution;
    workspaceChanges: LocalProjectChanges;
    workspaceEnvironments: LocalProjectEnvironments;
  }
}
