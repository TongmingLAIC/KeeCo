import { z } from 'zod';
import { projectCreateSchema, projectIdSchema } from './projects.js';

export const repositoryProviderSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export type RepositoryProvider = z.infer<typeof repositoryProviderSchema>;
export const repositorySegmentSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[\p{L}\p{N}_.-]+$/u)
  .refine((value) => value !== '.' && value !== '..');
export const repositoryPageSchema = z.strictObject({
  page: z.number().int().min(1).max(10000).default(1),
  perPage: z.number().int().min(1).max(100).default(30)
});
export const repositoryRefSchema = z.strictObject({
  owner: repositorySegmentSchema,
  repo: repositorySegmentSchema
});
export const repositoryBranchesQuerySchema = repositoryRefSchema.extend(repositoryPageSchema.shape);
export const repositoryConnectionSchema = z.strictObject({
  provider: repositoryProviderSchema,
  connectionId: projectIdSchema
});
/** Provider IDs remain external identifiers, never KeeCo entity IDs. */
export interface RemoteRepositoryView {
  provider: RepositoryProvider;
  externalId: string;
  owner: string;
  name: string;
  fullName: string;
  description: string;
  private: boolean;
  archived: boolean;
  defaultBranch: string | null;
  webUrl: string;
  cloneUrl: string;
  updatedAt: string | null;
}
export interface RemoteRepositoryPage {
  repositories: RemoteRepositoryView[];
  page: number;
  hasMore: boolean;
}
export interface RemoteBranchPage {
  branches: { name: string; commit: string; protected: boolean }[];
  page: number;
  hasMore: boolean;
}

export interface RemoteTagPage {
  tags: { name: string; commit: string }[];
  page: number;
  hasMore: boolean;
}
export interface RemoteReleasePage {
  releases: {
    id: string;
    tag: string;
    name: string;
    notes: string;
    notesTruncated: boolean;
    prerelease: boolean;
    draft: boolean;
  }[];
  page: number;
  hasMore: boolean;
}

export const repositoryPullListSchema = repositoryBranchesQuerySchema.extend({
  state: z.enum(['open', 'closed', 'all']).default('open')
});
export const repositoryPullRefSchema = repositoryRefSchema.extend({
  number: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
});
const repositoryCommitSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const repositoryPullFilesSchema = repositoryPullRefSchema.extend({
  ...repositoryPageSchema.shape,
  head: repositoryCommitSchema,
  base: repositoryCommitSchema
});
export const repositoryReviewReferenceSchema = repositoryConnectionSchema.extend(
  repositoryPullRefSchema.shape
);
export type RepositoryReviewReference = z.infer<typeof repositoryReviewReferenceSchema>;
export interface RepositoryPullView {
  number: number;
  title: string;
  body: string;
  bodyTruncated: boolean;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  author: string;
  webUrl: string;
  updatedAt: string | null;
  head: { ref: string; sha: string | null };
  base: { ref: string; sha: string | null };
}
export interface RepositoryPullPage {
  pulls: RepositoryPullView[];
  page: number;
  hasMore: boolean;
}
export interface RepositoryPullFile {
  path: string;
  previousPath: string | null;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed';
  additions: number | null;
  deletions: number | null;
  patch: string | null;
  patchIncomplete: boolean;
}
export interface RepositoryPullFiles {
  files: RepositoryPullFile[];
  page: number;
  hasMore: boolean;
  incomplete: boolean;
  head: string;
  base: string;
}

export const repositoryCloneDirectorySchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u)
  .refine(
    (value) => !/[. ]$/.test(value) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
  );
export const repositoryCloneRequestSchema = repositoryRefSchema.extend({
  directoryName: repositoryCloneDirectorySchema,
  selectionToken: z.string().min(32).max(128),
  commandKey: z.string().min(8).max(160)
});
export type RepositoryCloneRequest = z.infer<typeof repositoryCloneRequestSchema>;
export const repositoryProjectCloneRequestSchema = repositoryRefSchema
  .extend({
    name: projectCreateSchema.shape.name,
    commandKey: z.string().min(8).max(160)
  })
  .strict();
export type RepositoryProjectCloneRequest = z.infer<typeof repositoryProjectCloneRequestSchema>;
/** Tool arguments cannot use the Harness routing field `name`. */
export const repositoryProjectCloneOperationSchema = repositoryProjectCloneRequestSchema
  .omit({ name: true })
  .extend({ projectName: projectCreateSchema.shape.name });
export const repositoryCloneLookupSchema = z.strictObject({ jobId: projectIdSchema });
export const repositoryCloneStatusSchema = repositoryCloneLookupSchema.extend({
  waitMs: z.number().int().min(0).max(20_000).default(0)
});
export const repositoryCloneRecoverSchema = repositoryCloneLookupSchema.extend({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  confirm: z.literal(true)
});
export type RepositoryCloneRecoveryReview = {
  jobId: string;
  projectName: string;
  revision: string | null;
  unavailableReason: string | null;
} & (
  | { destinationKind: 'local-folder'; fileCount: null; totalBytes: null }
  | { destinationKind?: undefined; fileCount: number; totalBytes: number }
);
export interface RepositoryCloneView {
  id: string;
  provider: RepositoryProvider;
  connectionId: string;
  repository: string;
  destination: string;
  status: 'queued' | 'running' | 'canceling' | 'completed' | 'failed' | 'canceled' | 'interrupted';
  phase: 'preparing' | 'receiving' | 'resolving' | 'checkout' | 'binding' | 'finished';
  phasePercent: number | null;
  projectId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export const repositoryBranchNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      ![...value].some(
        (character) =>
          character.charCodeAt(0) <= 32 ||
          character.charCodeAt(0) === 127 ||
          '~^:?*[\\'.includes(character)
      ) &&
      !value.startsWith('-') &&
      !value.startsWith('/') &&
      !value.endsWith('/') &&
      !value.endsWith('.') &&
      !value.includes('..') &&
      !value.includes('@{') &&
      value !== '@' &&
      value.split('/').every((part) => !!part && !part.startsWith('.') && !part.endsWith('.lock'))
  );
export const repositoryPullCreateSchema = repositoryRefSchema
  .extend({
    commandKey: z.string().min(8).max(160),
    title: z.string().trim().min(1).max(256),
    body: z.string().max(60_000).default(''),
    head: repositoryBranchNameSchema,
    base: repositoryBranchNameSchema,
    headCommit: repositoryCommitSchema,
    baseCommit: repositoryCommitSchema,
    draft: z.boolean().default(true)
  })
  .refine((input) => input.head !== input.base, { message: '请选择不同的来源和目标分支。' });
export type RepositoryPullCreate = z.infer<typeof repositoryPullCreateSchema>;
export interface RepositoryPullSubmission {
  id: string;
  provider: RepositoryProvider;
  connectionId: string;
  owner: string;
  repo: string;
  title: string;
  head: string;
  base: string;
  status: 'pending' | 'succeeded' | 'rejected' | 'unknown';
  pull: RepositoryPullView | null;
  revisionChanged: boolean;
  message: string | null;
  createdAt: string;
}

export const repositoryProjectRefSchema = repositoryRefSchema.extend({
  projectId: projectIdSchema
});
export type RepositoryProjectRef = z.infer<typeof repositoryProjectRefSchema>;
export const repositoryPushLookupSchema = repositoryProjectRefSchema.extend({
  commandKey: z.string().min(8).max(160)
});
export type RepositoryPushLookup = z.infer<typeof repositoryPushLookupSchema>;
export const repositoryPushListSchema = repositoryProjectRefSchema.extend({
  commandKey: z.string().min(8).max(160).optional()
});
export type RepositoryPushList = z.infer<typeof repositoryPushListSchema>;
export const repositoryPushReviewSchema = repositoryProjectRefSchema.extend({
  branch: repositoryBranchNameSchema
});
export type RepositoryPushReviewRequest = z.infer<typeof repositoryPushReviewSchema>;
export const repositoryPushRequestSchema = repositoryPushReviewSchema.extend({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  commandKey: z.string().min(8).max(160)
});
export type RepositoryPushRequest = z.infer<typeof repositoryPushRequestSchema>;
export interface RepositoryPushReview {
  revision: string;
  projectId: string;
  provider: RepositoryProvider;
  repository: string;
  externalRepositoryId: string;
  sourceBranch: string;
  sourceCommit: string;
  branch: string;
  remoteCommit: string | null;
  commits: { commit: string; subject: string }[];
  truncated: boolean;
  unavailableReason: string | null;
}
export interface RepositoryPushSubmission {
  id: string;
  commandKey: string;
  projectId: string;
  provider: RepositoryProvider;
  repository: string;
  externalRepositoryId: string;
  branch: string;
  sourceCommit: string;
  remoteCommit: string | null;
  status: 'pending' | 'succeeded' | 'rejected' | 'unknown';
  writeAttempt: 'not-started' | 'may-have-started' | 'reported';
  message: string | null;
  createdAt: string;
  verification?: RepositoryPushVerification;
}
/** A remote observation does not change the historical write receipt. */
export interface RepositoryPushVerification {
  id: string;
  submissionId: string;
  observedCommit: string;
  matches: boolean;
  checkedAt: string;
}

/** externalId is an expected observation, independently resolved by the provider. */
export const projectRepositorySetSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  repository: repositoryConnectionSchema
    .extend({
      ...repositoryRefSchema.shape,
      externalId: z.string().min(1).max(200),
      branch: repositoryBranchNameSchema.nullable()
    })
    .nullable()
});

export interface RepositoryFetchResult {
  projectId: string;
  provider: RepositoryProvider;
  repository: string;
  externalRepositoryId: string;
  branch: string;
  commit: string;
  previousCommit: string | null;
  /** Comparison is an observation of this exact local commit, not a live status. */
  localCommit: string | null;
  ahead: number | null;
  behind: number | null;
  related: boolean | null;
  commits: { commit: string; subject: string }[];
  truncated: boolean;
  fetchedAt: string;
}

export const repositoryFetchRequestSchema = repositoryPushReviewSchema.extend({
  expectedRepositoryId: z.string().min(1).max(200)
});
export type RepositoryFetchRequest = z.infer<typeof repositoryFetchRequestSchema>;

export const repositoryCompareRequestSchema = repositoryFetchRequestSchema.extend({
  localCommit: repositoryCommitSchema.nullable().default(null),
  remoteCommit: repositoryCommitSchema
});
export type RepositoryCompareRequest = z.infer<typeof repositoryCompareRequestSchema>;
export const repositoryComparisonPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !path.includes('\0') &&
      !path.includes('\\') &&
      !path.startsWith('/') &&
      path.split('/').every((part) => part && part !== '.' && part !== '..')
  );
export const repositoryCompareFileSchema = repositoryCompareRequestSchema.extend({
  path: repositoryComparisonPathSchema,
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/)
});
export type RepositoryCompareFileRequest = z.infer<typeof repositoryCompareFileSchema>;
export const repositoryComparisonReferenceSchema = repositoryConnectionSchema.extend(
  repositoryCompareRequestSchema.shape
);
export type RepositoryComparisonReference = z.infer<typeof repositoryComparisonReferenceSchema>;
export interface RepositoryComparisonFile {
  path: string;
  previousPath: string | null;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'changed';
  kind: 'file' | 'symlink' | 'submodule';
}
export interface RepositoryComparison {
  revision: string;
  localCommit: string | null;
  remoteCommit: string;
  baseCommit: string | null;
  mode: 'incoming' | 'unrelated' | 'initial';
  files: RepositoryComparisonFile[];
  truncated: boolean;
}
export interface RepositoryComparisonPatch {
  revision: string;
  file: RepositoryComparisonFile;
  patch: string | null;
  unavailableReason: string | null;
}

export const repositoryIntegrateReviewSchema = repositoryCompareRequestSchema.extend({
  expectedComparisonRevision: z.string().regex(/^[a-f0-9]{64}$/)
});
export type RepositoryIntegrateReviewRequest = z.infer<typeof repositoryIntegrateReviewSchema>;
export const repositoryIntegrateSchema = repositoryIntegrateReviewSchema.extend({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  confirm: z.literal(true)
});
export type RepositoryIntegrateRequest = z.infer<typeof repositoryIntegrateSchema>;
export interface RepositoryIntegrateReview {
  revision: string;
  localBranch: string | null;
  localCommit: string | null;
  remoteCommit: string;
  mode: 'fast-forward' | 'merge' | 'current' | 'unavailable';
  affectedPaths: string[];
  unavailableReason?: string;
}
export interface RepositoryIntegrateResult {
  state: 'complete' | 'paused' | 'unknown';
  notice: string;
}
