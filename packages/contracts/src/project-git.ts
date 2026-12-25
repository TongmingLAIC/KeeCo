import { z } from 'zod';
import { projectFilePathSchema } from './projects.js';

/** Structured observations from Git, never executable paths or authorization. */
export interface ProjectGitChange {
  path: string;
  originalPath?: string;
  index: string;
  worktree: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
}

/** Parse porcelain v1 -z. NUL boundaries preserve spaces, arrows and Unicode. */
export function parseProjectGitStatus(output: string): {
  branch: string | null;
  changes: ProjectGitChange[];
  entries: string[];
  incomplete: boolean;
} {
  const records = output.split('\0');
  const incomplete = records.pop() !== '';
  let branch: string | null = null;
  const changes: ProjectGitChange[] = [];
  const entries: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.startsWith('## ')) {
      const head = record.slice(3).split('...')[0]!;
      branch = head.startsWith('HEAD (')
        ? null
        : head.replace(/^(No commits yet on |Initial commit on )/, '');
      continue;
    }
    if (record.length < 4 || record[2] !== ' ') continue;
    const index = record[0]!;
    const worktree = record[1]!;
    const path = record.slice(3);
    const renamed = /[RC]/.test(index + worktree);
    const originalPath = renamed ? records[++i] : undefined;
    if (renamed && originalPath === undefined)
      return { branch, changes, entries, incomplete: true };
    const status = index + worktree;
    const conflicted = ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(status);
    const untracked = status === '??';
    changes.push({
      path,
      ...(originalPath !== undefined ? { originalPath } : {}),
      index,
      worktree,
      status,
      staged: ![' ', '?', '!'].includes(index),
      unstaged: ![' ', '?', '!'].includes(worktree),
      untracked,
      conflicted
    });
    // Existing text consumers still receive unambiguous C-compatible quoted paths.
    entries.push(
      `${status} ${originalPath === undefined ? '' : `${JSON.stringify(originalPath)} -> `}${JSON.stringify(path)}`
    );
  }
  return { branch, changes, entries, incomplete: incomplete && output.length > 0 };
}

export interface ProjectDiffLine {
  kind: 'context' | 'added' | 'removed' | 'notice';
  text: string;
  oldLine?: number;
  newLine?: number;
}
export interface ProjectDiffHunk {
  heading: string;
  lines: ProjectDiffLine[];
}
export interface ProjectDiffFile {
  header: string;
  metadata: string[];
  hunks: ProjectDiffHunk[];
  added: number;
  removed: number;
  binary: boolean;
}

/** Parses bounded unified patch text without treating source text as markup. */
export function parseProjectDiff(patch: string): ProjectDiffFile[] {
  const files: ProjectDiffFile[] = [];
  let file: ProjectDiffFile | undefined;
  let hunk: ProjectDiffHunk | undefined;
  let oldLine = 0,
    newLine = 0,
    oldRemaining = 0,
    newRemaining = 0;
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('diff --cc ') ||
      line.startsWith('diff --combined ')
    ) {
      file = { header: line, metadata: [], hunks: [], added: 0, removed: 0, binary: false };
      files.push(file);
      hunk = undefined;
      oldRemaining = newRemaining = 0;
      continue;
    }
    if (!file) {
      file = { header: '', metadata: [], hunks: [], added: 0, removed: 0, binary: false };
      files.push(file);
    }
    const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (range) {
      oldLine = Number(range[1]);
      newLine = Number(range[3]);
      oldRemaining = Number(range[2] ?? 1);
      newRemaining = Number(range[4] ?? 1);
      hunk = { heading: line, lines: [] };
      file.hunks.push(hunk);
    } else if (hunk && line.startsWith('\\')) {
      hunk.lines.push({ kind: 'notice', text: line.slice(1).trimStart() });
    } else if (hunk && line.startsWith('+') && newRemaining > 0) {
      hunk.lines.push({ kind: 'added', text: line.slice(1), newLine: newLine++ });
      newRemaining--;
      file.added++;
    } else if (hunk && line.startsWith('-') && oldRemaining > 0) {
      hunk.lines.push({ kind: 'removed', text: line.slice(1), oldLine: oldLine++ });
      oldRemaining--;
      file.removed++;
    } else if (hunk && line.startsWith(' ') && oldRemaining > 0 && newRemaining > 0) {
      hunk.lines.push({
        kind: 'context',
        text: line.slice(1),
        oldLine: oldLine++,
        newLine: newLine++
      });
      oldRemaining--;
      newRemaining--;
    } else {
      hunk = undefined;
      file.metadata.push(line);
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.binary = true;
    }
  }
  return files;
}

/** Revision describes observed Git data, not an entity or an authorization token. */
export interface ProjectGitIndexReview {
  revision: string;
  stagePaths: string[];
  unstagePaths: string[];
  blockedPaths: string[];
}
export const projectGitIndexUpdateSchema = z.strictObject({
  action: z.enum(['stage', 'unstage']),
  paths: z.array(projectFilePathSchema).min(1).max(100),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/)
});
export type ProjectGitIndexUpdate = z.infer<typeof projectGitIndexUpdateSchema>;

export interface ProjectGitConflictVersion {
  state: 'text' | 'absent' | 'unavailable';
  text?: string;
  reason?: string;
  oid?: string;
  mode?: string;
}
export interface ProjectGitConflictReview {
  path: string;
  revision: string;
  base: ProjectGitConflictVersion;
  current: ProjectGitConflictVersion;
  incoming: ProjectGitConflictVersion;
  working: ProjectGitConflictVersion;
  canResolve: boolean;
  hasMarkers: boolean;
}
export const projectGitConflictResolveSchema = z.strictObject({
  path: projectFilePathSchema,
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  acknowledgeMarkers: z.boolean().default(false)
});
export type ProjectGitConflictResolve = z.infer<typeof projectGitConflictResolveSchema>;

export interface ProjectGitCommitReview {
  revision: string;
  branch: string | null;
  paths: string[];
  author: { name: string; email: string };
  unavailableReason?: string;
}
export const projectGitCommitSchema = z.strictObject({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  message: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((value) => !value.includes('\0')),
  author: z.strictObject({
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[^<>\r\n\0]+$/),
    email: z.email().max(254)
  })
});
export type ProjectGitCommit = z.infer<typeof projectGitCommitSchema>;
export interface ProjectGitCommitResult {
  commit: string;
  branch: string;
  paths: string[];
}

export interface ProjectGitBranchesReview {
  revision: string;
  current: string | null;
  head: string | null;
  branches: { name: string; commit: string | null; checkedOutElsewhere: boolean }[];
  truncated: boolean;
  unavailableReason?: string;
}
export const projectGitBranchChangeSchema = z.strictObject({
  action: z.enum(['create', 'switch']),
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^-\s\0][^\r\n\0]*$/)
    .refine((name) => !name.includes('@{')),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/)
});
export type ProjectGitBranchChange = z.infer<typeof projectGitBranchChangeSchema>;
export interface ProjectGitBranchResult {
  branch: string;
  head: string | null;
  sync?: {
    conflicts: { path: string; reason: string }[];
    rejected: { path: string; reason: string }[];
    skippedOversized: string[];
    skippedInvalid: string[];
    scanTruncated: boolean;
  };
}

export type ProjectGitOperationKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'sequencer';
export interface ProjectGitOperationReview {
  revision: string;
  kind: ProjectGitOperationKind | null;
  branch: string | null;
  conflicts: string[];
  changedPaths: string[];
  affectedPaths: string[];
  stagedPaths: string[];
  message: string;
  author: { name: string; email: string };
  step?: number;
  total?: number;
  continueUnavailable?: string;
  abortUnavailable?: string;
}
export const projectGitOperationActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('continue'),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    author: projectGitCommitSchema.shape.author
  }),
  z.strictObject({
    action: z.literal('abort'),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    confirmDiscard: z.literal(true)
  })
]);
export type ProjectGitOperationAction = z.infer<typeof projectGitOperationActionSchema>;
export interface ProjectGitOperationResult {
  state: 'complete' | 'paused' | 'unknown';
  notice: string;
  review?: ProjectGitOperationReview;
  sync?: {
    changed: string[];
    conflicts: { path: string; reason: string }[];
    rejected: { path: string; reason: string }[];
    skippedOversized: string[];
    skippedInvalid: string[];
    scanTruncated: boolean;
  };
}

export interface GitCall {
  actor: { tenantId: string; userId: string };
  sessionId: string;
  signal?: AbortSignal;
}
export interface GitWorkbenchPort {
  review(
    input: GitCall &
      ({ view: 'index' | 'commit' | 'branches' | 'operation' } | { view: 'conflict'; path: string })
  ): Promise<object>;
  updateIndex(input: GitCall & ProjectGitIndexUpdate): Promise<object>;
  commitStaged(input: GitCall & ProjectGitCommit): Promise<object>;
  changeBranch(input: GitCall & ProjectGitBranchChange): Promise<object>;
  resolveConflict(input: GitCall & ProjectGitConflictResolve): Promise<object>;
  operate(input: GitCall & ProjectGitOperationAction): Promise<object>;
}
