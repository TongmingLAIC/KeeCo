/**
 * WP13 step 1 + step 3 — the browser task flow profile: parameters,
 * preconditions, verifier and failure-takeover points of a LONG browser
 * task, saved through the EXISTING Skill system (drafts, immutable
 * revisions, revocation rollback). This module owns only the profile SHAPE,
 * its serialized instruction-document form, and the two WP13 rules that make
 * a saved flow trustworthy flow memory:
 *
 * - 禁止秘密/旧坐标成为流程记忆 (step 3): `flowMemoryLint` refuses saved
 *   documents that carry credential-shaped assignments or run-scoped
 *   coordinates (target refs, observation ids, frame tokens, pixel refs,
 *   revision counters). A flow is REUSABLE knowledge; a secret or a
 *   coordinate minted in one session is neither.
 * - 优化版经离线测试后生效 (step 3): `validateTaskFlowOffline` is that
 *   offline test — a pure structural dry-run (schema, parameter identity,
 *   lint) with no browser and no model. Publishing refuses without a
 *   passing report; what "offline" honestly covers is recorded as a boundary
 *   in the composition docs, never overstated as a live-browser rehearsal.
 *
 * Deliberately NOT here: any scheduler, dispatcher or run authority (WP13:
 * 不新建浏览器调度器). Precondition KINDS reuse the pre-run gate vocabulary
 * (step 2) so a profile's expectations and the browser.open gate speak the
 * same language, but the gate stays the runtime's own facts port.
 */

import { z } from 'zod';

/** Fenced-block infostring marking the machine-readable profile in the doc. */
export const TASK_PROFILE_BLOCK = 'browser-task-profile';

export const taskFlowPreconditionKinds = [
  'login_required',
  'node_online',
  'budget_headroom',
  'deadline',
  'manual_confirmation'
] as const;

export const taskFlowTakeoverTriggers = [
  'login_expired',
  'captcha',
  'payment',
  'confirmation',
  'unexpected_state'
] as const;

const parameterSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/, 'parameter name must be an identifier'),
  description: z.string().max(500).default(''),
  required: z.boolean(),
  defaultValue: z.string().max(500).optional()
});

const preconditionSchema = z.strictObject({
  kind: z.enum(taskFlowPreconditionKinds),
  detail: z.string().max(500).default('')
});

const takeoverPointSchema = z.strictObject({
  on: z.enum(taskFlowTakeoverTriggers),
  instruction: z.string().min(1).max(1_000)
});

export const browserTaskProfileSchema = z.strictObject({
  name: z.string().min(1).max(120),
  description: z.string().max(2_000).default(''),
  parameters: z.array(parameterSchema).max(32).default([]),
  preconditions: z.array(preconditionSchema).max(16).default([]),
  verifier: z.strictObject({
    steps: z.array(z.string().min(1).max(500)).min(1).max(16)
  }),
  takeoverPoints: z.array(takeoverPointSchema).max(16).default([]),
  instructions: z.string().min(1).max(20_000)
});

export type BrowserTaskProfile = z.infer<typeof browserTaskProfileSchema>;

export type TaskProfileParseResult =
  | { ok: true; profile: BrowserTaskProfile }
  | {
      ok: false;
      code: 'profile_missing' | 'profile_ambiguous' | 'profile_invalid';
      message: string;
    };

/** The instruction-document form: a header, then ONE fenced profile block. */
export function serializeTaskProfile(profile: BrowserTaskProfile): string {
  return `# 浏览器任务流程：${profile.name}\n\n\`\`\`${TASK_PROFILE_BLOCK}\n${JSON.stringify(
    profile,
    null,
    2
  )}\n\`\`\`\n`;
}

const profileBlockPattern = new RegExp(
  `^\\\`\\\`\\\`${TASK_PROFILE_BLOCK}[ \\t]*\\n([\\s\\S]*?)^\\\`\\\`\\\`[ \\t]*$`,
  'gm'
);

export function parseTaskProfile(text: string): TaskProfileParseResult {
  const blocks: string[] = [];
  for (const match of text.matchAll(profileBlockPattern)) blocks.push(match[1]!);
  if (blocks.length === 0)
    return {
      ok: false,
      code: 'profile_missing',
      message: 'the document carries no browser-task-profile block'
    };
  if (blocks.length > 1)
    return {
      ok: false,
      code: 'profile_ambiguous',
      message: 'the document carries more than one browser-task-profile block'
    };
  let raw: unknown;
  try {
    raw = JSON.parse(blocks[0]!);
  } catch (error) {
    return {
      ok: false,
      code: 'profile_invalid',
      message: `profile block is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`
    };
  }
  const parsed = browserTaskProfileSchema.safeParse(raw);
  if (!parsed.success)
    return {
      ok: false,
      code: 'profile_invalid',
      message: `profile block failed validation: ${parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`
    };
  return { ok: true, profile: parsed.data };
}

// -- flow-memory lint (禁止秘密/旧坐标成为流程记忆) -----------------------------

export type FlowMemoryFinding = {
  kind: 'secret' | 'stale_coordinate';
  code: string;
  /** Trimmed matched evidence, bounded — enough to locate, never a full secret. */
  evidence: string;
};

/**
 * High-precision credential/coordinate detectors. Precision over recall: each
 * rule names a shape that is never legitimate in a reusable flow document.
 * The evidence field is capped at 60 chars and secrets are masked after the
 * first 4 characters — findings are for locating the violation, not for
 * echoing the secret back.
 *
 * Quote anchoring is ESCAPE-TOLERANT (`\\?"`): the serialized form carries
 * instructions/verifier prose inside the fenced JSON block, where quotes
 * appear as `\"` — a rule that only matched raw quotes would let the same
 * violation through just by riding inside a string value.
 */
const SECRET_RULES: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  {
    code: 'secret_assignment',
    pattern:
      /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)\b(?:\\?["'`])?\s*[:=]\s*\\?["'`]?[^\s"'`]{6,}/i
  },
  { code: 'secret_bearer', pattern: /\bauthorization\s*:\s*bearer\s+[a-z0-9._~+/=-]{10,}/i },
  { code: 'secret_cookie', pattern: /\bcookie\b(?:\\?["'`])?\s*[:=]\s*\\?["'`]?[^\s"'`]{16,}/i }
];

const STALE_COORDINATE_RULES: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  // Run-scoped reference keys from the observation/target registry.
  {
    code: 'target_reference',
    pattern: /\\?"(?:targetRef|observationId|transformRevision)\\?"\s*:/
  },
  // Picker pixel-ref convention (WP09 image annotations).
  { code: 'pixel_reference', pattern: /\bimage:x=\d+,y=\d+\b/ },
  // Frame-surface tokens (`frame:<token>` targetRefs).
  { code: 'frame_token', pattern: /\bframe:[A-Za-z0-9_-]{4,}\b/ },
  // The profile schema has no revision counter — any occurrence is stale.
  { code: 'revision_counter', pattern: /\\?"revision\\?"\s*:\s*\d+/ }
];

const maskEvidence = (raw: string): string => {
  const trimmed = raw.trim().slice(0, 60);
  return trimmed.length <= 4 ? trimmed : `${trimmed.slice(0, 4)}…`;
};

/** Lint a serialized flow document (or any candidate text) for flow-memory violations. */
export function flowMemoryLint(text: string): FlowMemoryFinding[] {
  const findings: FlowMemoryFinding[] = [];
  for (const rule of SECRET_RULES)
    for (const match of text.matchAll(new RegExp(rule.pattern.source, rule.pattern.flags + 'g')))
      findings.push({ kind: 'secret', code: rule.code, evidence: maskEvidence(match[0]) });
  for (const rule of STALE_COORDINATE_RULES)
    for (const ruleMatch of text.matchAll(
      new RegExp(rule.pattern.source, rule.pattern.flags + 'g')
    ))
      findings.push({
        kind: 'stale_coordinate',
        code: rule.code,
        evidence: maskEvidence(ruleMatch[0]!)
      });
  return findings;
}

// -- offline validation (优化版经离线测试后生效) --------------------------------

export type OfflineValidationFinding = {
  severity: 'error' | 'warning';
  code: string;
  detail: string;
};

export type OfflineValidationReport = {
  passed: boolean;
  findings: OfflineValidationFinding[];
};

/**
 * The offline test a flow revision must pass before publish: a pure
 * structural dry-run over the SERIALIZED document (schema shape rides the
 * parse; lint rides the text) plus profile-level invariants. No browser, no
 * model, no network — what it proves is limited and stated: the document is
 * a well-formed profile and carries no secrets or stale coordinates.
 */
export function validateTaskFlowOffline(profile: BrowserTaskProfile): OfflineValidationReport {
  const findings: OfflineValidationFinding[] = [];
  for (const finding of flowMemoryLint(serializeTaskProfile(profile)))
    findings.push({
      severity: 'error',
      code:
        finding.kind === 'secret' ? `flow_secret_${finding.code}` : `flow_stale_${finding.code}`,
      detail: `${finding.code}: ${finding.evidence}`
    });
  const names = new Set<string>();
  for (const parameter of profile.parameters) {
    if (names.has(parameter.name))
      findings.push({
        severity: 'error',
        code: 'flow_parameter_duplicate',
        detail: `duplicate parameter name ${parameter.name}`
      });
    names.add(parameter.name);
    if (!parameter.required && parameter.defaultValue === undefined)
      findings.push({
        severity: 'warning',
        code: 'flow_parameter_no_default',
        detail: `optional parameter ${parameter.name} has no default value`
      });
  }
  if (profile.preconditions.length === 0)
    findings.push({
      severity: 'warning',
      code: 'flow_no_preconditions',
      detail: 'the flow declares no preconditions'
    });
  if (profile.takeoverPoints.length === 0)
    findings.push({
      severity: 'warning',
      code: 'flow_no_takeover_point',
      detail: 'the flow declares no failure takeover points'
    });
  return { passed: !findings.some((finding) => finding.severity === 'error'), findings };
}
