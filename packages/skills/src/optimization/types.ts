import { createHash } from 'node:crypto';
import { z } from 'zod';

export class AkoError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'AkoError';
  }
}

export const checkSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('exact'), value: z.string().min(1).max(4096) }),
  z.object({ kind: z.literal('includes'), value: z.string().min(1).max(4096) }),
  z.object({ kind: z.literal('excludes'), value: z.string().min(1).max(4096) }),
  z.object({ kind: z.literal('json_valid') }),
  z.object({
    kind: z.literal('json_field_equals'),
    path: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,7}$/),
    value: z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()])
  }),
  z
    .object({
      kind: z.literal('number_range'),
      min: z.number().finite(),
      max: z.number().finite()
    })
    .refine((value) => value.min <= value.max)
]);
export type AkoCheck = z.infer<typeof checkSchema>;

export const caseSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  partition: z.enum(['train', 'holdout']),
  prompt: z.string().trim().min(1).max(8192),
  checks: z.array(checkSchema).min(1).max(12),
  weight: z.number().int().min(1).max(100).default(1),
  critical: z.boolean().default(false)
});
export type AkoCase = z.infer<typeof caseSchema>;

export const suiteInputSchema = z.object({
  skillId: z.string().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(160),
  cases: z.array(caseSchema).min(2).max(24),
  repeats: z.number().int().min(1).max(3).default(1),
  minGain: z.number().min(0.01).max(1).default(0.05),
  maxCandidateTokens: z.number().int().min(1).max(1_000_000).nullable().default(null),
  maxCandidateLatencyMs: z.number().int().min(1).max(3_600_000).nullable().default(null)
});
export type AkoSuiteInput = z.input<typeof suiteInputSchema>;

export interface AkoActor {
  tenantId: string;
  userId: string;
}

export interface AkoSuite {
  id: string;
  tenantId: string;
  skillId?: string;
  name: string;
  cases: AkoCase[];
  repeats: number;
  minGain: number;
  maxCandidateTokens: number | null;
  maxCandidateLatencyMs: number | null;
  digest: string;
  createdBy: string;
  createdAt: string;
}

export interface AkoCandidate {
  id: string;
  tenantId: string;
  skillId: string;
  baseRevisionId: string;
  baseManifestDigest: string;
  parentCandidateId: string | null;
  instruction: string;
  instructionDigest: string;
  createdBy: string;
  createdAt: string;
}

export interface AkoTrial {
  caseId: string;
  partition: AkoCase['partition'];
  repeat: number;
  variant: 'baseline' | 'candidate';
  passed: boolean;
  failedChecks: number[];
  outputDigest: string | null;
  modelFingerprint: string | null;
  totalTokens: number | null;
  latencyMs: number;
  errorCode: string | null;
}

export interface AkoPartitionScore {
  baseline: number;
  candidate: number;
}

export interface AkoReport {
  id: string;
  reportDigest: string;
  tenantId: string;
  suiteId: string;
  suiteDigest: string;
  candidateId: string;
  candidateDigest: string;
  baseRevisionId: string;
  baseManifestDigest: string;
  modelIdentifier: string;
  environmentDigest: string;
  trials: AkoTrial[];
  train: AkoPartitionScore;
  holdout: AkoPartitionScore;
  baselineTokens: number;
  candidateTokens: number;
  baselineLatencyMs: number;
  candidateLatencyMs: number;
  complete: boolean;
  eligible: boolean;
  reasonCodes: string[];
  createdBy: string;
  createdAt: string;
}

export interface SkillUpgradeRequest {
  sourceInputSeq?: number;
  answeringInputSeq?: number;
  id: string;
  tenantId: string;
  /** Unmapped historical requests remain readable evidence, never approvable. */
  sessionId: string | null;
  requestedBy: string;
  reportId: string;
  candidateId: string;
  baseRevisionId: string;
  status: 'pending' | 'approved' | 'publishing' | 'rejected' | 'published' | 'failed';
  decidedBy: string | null;
  decidedAt: string | null;
  promotionLeaseUntil: string | null;
  promotionClaimId: string | null;
  revisionId: string | null;
  createdAt: string;
}

export interface AkoExecutor {
  run(input: {
    actor: AkoActor;
    modelIdentifier: string;
    instruction: string;
    prompt: string;
    signal: AbortSignal;
  }): Promise<{ content: string; modelFingerprint: string; totalTokens?: number }>;
}

export interface AkoProposer {
  propose(input: {
    actor: AkoActor;
    modelIdentifier: string;
    instruction: string;
    trainingCases: readonly AkoCase[];
    trainingFailures: readonly string[];
    signal: AbortSignal;
  }): Promise<string>;
}

export interface AkoInstructionAssetWriter {
  write(actor: AkoActor, content: string): Promise<{ digest: string; sizeBytes: number }>;
}

export function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(stableStringify(value)).digest('hex')}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(',')}}`;
}
