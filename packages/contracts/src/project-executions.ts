import { z } from 'zod';
import { projectFilePathSchema } from './projects.js';

/** Source transport limits apply before staging and again inside each sandbox. */
export const projectSourceLimits = {
  entries: 64_000,
  files: 32_000,
  fileBytes: 16 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024
} as const;

export const projectSourcePathsSchema = z
  .array(
    projectFilePathSchema.refine(
      (path) => !/^[A-Za-z]:|[*?[\]{}]/u.test(path),
      '请使用项目相对路径，不能使用通配符。'
    )
  )
  .min(1)
  .max(100);

export function normalizeProjectSourcePaths(paths: readonly string[]): string[] {
  const selected = new Set(projectSourcePathsSchema.parse(paths));
  return [...selected].sort().filter((path) => {
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1))
      if (selected.has(path.slice(0, i))) return false;
    return true;
  });
}

export interface ProjectCommandOutput {
  text: string;
  totalBytes: number;
  truncated: boolean;
}
export interface ProjectCommandResult {
  /** Matched the bytes and modes read back inside the snapshot runner before successful execution. */
  verifiedSourceDigest?: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  canceled: boolean;
  durationMs: number;
  image: string;
  /** Requested dependency inputs, not a claim that preparation or the command succeeded. */
  dependencySnapshot?: {
    manager: 'npm';
    root: string;
    digest: string;
    policy: 'npm-ci-offline-ignore-scripts-v1';
  };
  stdout: ProjectCommandOutput;
  stderr: ProjectCommandOutput;
  workspace?: {
    conflicts: { path: string; reason: string }[];
    rejected: { path: string; reason: string }[];
    skippedOversized: string[];
    skippedInvalid: string[];
    scanTruncated: boolean;
  };
}
export interface ProjectExecutionRecord {
  id: string;
  projectId: string;
  sessionId: string;
  command: string[];
  cwd: string;
  sourcePaths?: string[];
  verifyBehavior?: string;
  folderRevision?: number;
  sourceDigest: string;
  sandboxBackend?: 'docker' | 'seatbelt' | 'bubblewrap';
  sourceSnapshotVersion?: 'code-tree-v2' | 'managed-code-tree-v1';
  excluded: string[];
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  startedAt: string;
  completedAt: string | null;
  result: ProjectCommandResult | null;
  failureStage?: 'snapshot' | 'dependencies' | 'execution' | 'verification' | 'cleanup';
  /** Hints extracted from process output. Only paths in the executed snapshot are resolved. */
  diagnostics?: {
    kind: 'command' | 'timeout' | 'canceled' | 'signal' | 'unverified';
    locations: { path: string; line: number; column?: number; version: number }[];
    excerpts?: string[];
    failureKey?: string;
  };
  retry?: {
    previousExecutionId: string;
    inputsChanged: boolean;
    outcome: 'same-failure' | 'different-failure' | 'passed';
  };
  error?: string;
  sourceCurrent?: boolean | null;
}
export interface ProjectExecutionReview {
  sourceDigest: string;
  executionPolicy: string;
  executions: ProjectExecutionRecord[];
  /** Opaque position for the next, older page. Owned records remain independently authorized. */
  nextCursor: string | null;
}
const executionId = z.uuidv7().refine((value) => value === value.toLowerCase());
export const projectExecutionQuerySchema = z
  .strictObject({
    before: executionId.optional(),
    executionId: executionId.optional()
  })
  .refine((query) => !(query.before && query.executionId), {
    message: '分页位置与指定执行记录不能同时使用。'
  });
export type ProjectExecutionQuery = z.infer<typeof projectExecutionQuerySchema>;
